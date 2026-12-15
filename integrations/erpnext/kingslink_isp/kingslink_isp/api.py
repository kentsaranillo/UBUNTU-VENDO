"""Authenticated Desk RPCs. Financial posting stays in native ERPNext documents."""
import json
import re
import secrets
import hashlib
import hmac
from datetime import datetime, timezone
from uuid import uuid4
from zoneinfo import ZoneInfo
import frappe
from frappe.utils import getdate, get_datetime, now_datetime
from frappe.utils.password import get_encryption_key
from . import permissions as access
from .logic import canonical, digest, uuid_value
from .models import save_internal, company
from . import billing, bridge

PUBLIC_FIELDS = ["name", "customer", "customer_name", "plan", "billing_mode", "installation_status", "manual_hold", "closed",
                 "desired_enabled", "desired_until", "desired_sequence", "observed_state", "observed_mode", "observed_at",
                 "observed_sequence", "observed_fresh", "modified", "last_error", "configuration_revision", "installation_work_order"]


def iso(value):
    if not value: return None
    stamp = get_datetime(value)
    if stamp.tzinfo is None: stamp = stamp.replace(tzinfo=ZoneInfo("Asia/Manila"))
    return stamp.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")


def public(sub):
    row = {key: sub.get(key) for key in PUBLIC_FIELDS}
    for key in ("desired_until", "observed_at"): row[key] = iso(row[key])
    # A last-known witness and confirmation of the current command are different.
    witness = {"mode": row["observed_mode"] or "unknown", "at": row["observed_at"]} if row["observed_at"] else None
    stamp = get_datetime(sub.get("observed_at")) if sub.get("observed_at") else None
    fresh = bool(row["observed_fresh"] and stamp and -5 <= (now_datetime() - stamp).total_seconds() <= 20)
    row["observed_fresh"] = fresh
    row["last_known_observation"] = witness
    if not fresh:
        row["observed_mode"], row["observed_at"] = "unknown", None
        if row["observed_state"] == "applied": row["observed_state"] = "stale"
    return row


def choose_branch(branch=None):
    names = access.branches()
    if branch:
        access.require(branch)
        return branch
    return names[0] if names else None


@frappe.whitelist()
def dashboard(branch=None):
    access.require()
    branch = choose_branch(branch)
    manager, operator = bool(access.roles() & access.OWNER), bool(access.roles() & access.OPERATE)
    branches = [{"name": name, "label": frappe.db.get_value("ISP Branch", name, "branch_name")} for name in access.branches()]
    rows = frappe.get_all("ISP Subscription", filters={"branch": branch}, fields=PUBLIC_FIELDS, limit_page_length=200, order_by="creation desc") if branch else []
    rows = [public(row) for row in rows]
    settings = frappe.get_single("ISP Settings")
    plans = frappe.get_all("ISP Plan", filters={"company": settings.company, "enabled": 1},
                           fields=["name", "plan_name", "access_kind", "monthly_centavos", "download_kbps", "upload_kbps"]) if settings.company else []
    gateways = frappe.get_all("ISP Gateway", filters={"branch": branch, "enabled": 1}, fields=["name", "gateway_name"]) if branch else []
    return {"branches": branches, "selected_branch": branch, "permissions": {"onboard": bool(operator and branch and settings.enabled),
            "complete_installation": operator, "settings": manager}, "plans": plans, "gateways": gateways, "subscriptions": rows,
            "counts": {"subscriptions": frappe.db.count("ISP Subscription", {"branch": branch}) if branch else 0,
                       "pending_installation": frappe.db.count("ISP Subscription", {"branch": branch, "installation_status": "Pending"}) if branch else 0},
            "limits": {"subscriptions": 200}, "bridge": {"enabled": bool(settings.enabled), "state": "enabled" if settings.enabled else "disabled"}}


@frappe.whitelist(methods=["POST"])
def onboard(request_id, branch, plan, gateway, customer_name, billing_mode="Prepaid", billing_start=None,
            username=None, password=None, mac_address=None, phone=None, address=None, account_mode="auto", ip_address=None, create_installation_work=None):
    access.require(branch, access.OPERATE)
    if not billing.configured(): frappe.throw("Enable and configure ISP Settings before onboarding")
    try: request_id = uuid_value(request_id)
    except (TypeError, ValueError): frappe.throw("A request UUID is required")
    if billing_mode not in ("Prepaid", "Postpaid") or account_mode not in ("auto", "manual"):
        frappe.throw("Choose billing and account modes")
    if not isinstance(customer_name, str) or not 1 <= len(customer_name.strip()) <= 120 or re.search(r"[\x00-\x1f\x7f]", customer_name):
        frappe.throw("Enter a customer name up to 120 characters")
    if any(value is not None and not isinstance(value, str) for value in (phone, address)): frappe.throw("Enter contact details as text")
    if len(phone or "") > 60 or len(address or "") > 500: frappe.throw("Contact details are too long")
    if re.search(r"[\x00-\x1f\x7f]", phone or "") or re.search(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]", address or ""):
        frappe.throw("Contact details contain unsupported characters")
    start = getdate(billing_start) if billing_start else None
    if start and start < getdate(now_datetime()): frappe.throw("Billing cannot start before installation")
    values = {"branch": branch, "plan": plan, "gateway": gateway, "customer_name": customer_name.strip(), "billing_mode": billing_mode,
              "billing_start": str(start) if start else None, "username": username, "mac_address": mac_address,
              "phone": phone, "address": address, "account_mode": account_mode, "ip_address": ip_address,
              # Never persist the password itself in an idempotency hash input record.
              "credential_verifier": hmac.new(get_encryption_key().encode(), (password or "").encode(), hashlib.sha256).hexdigest(), "actor": frappe.session.user}
    # Preserve the exact historical fingerprint when this new option is omitted.
    # Existing requests replay read-only and must never gain a job retroactively.
    make_work = 1
    if create_installation_work is not None:
        supplied = int(create_installation_work) if isinstance(create_installation_work, bool) else create_installation_work
        if str(supplied) not in ("0", "1"): frappe.throw("Choose whether to create installation work")
        make_work = int(supplied)
        values["create_installation_work"] = make_work
    fingerprint = digest(values)
    # Lock a stable branch row before checking request ID/creating linked documents.
    frappe.db.sql("SELECT name FROM `tabISP Branch` WHERE name=%s FOR UPDATE", branch)
    existing = frappe.db.get_value("ISP Subscription", {"onboard_request_id": request_id}, ["name", "branch", "onboard_fingerprint", "onboard_installation_work_order"], as_dict=True)
    if existing:
        if existing.branch != branch or existing.onboard_fingerprint != fingerprint:
            frappe.throw("This request was already used with different onboarding details")
        return {"subscription": existing.name, "customer": frappe.db.get_value("ISP Subscription", existing.name, "customer"), "work_order": existing.onboard_installation_work_order, "replayed": True}
    location = frappe.get_doc("ISP Branch", branch)
    settings = frappe.get_single("ISP Settings")
    company(location.company)
    if not location.enabled or location.company != settings.company: frappe.throw("Choose an enabled branch of the configured ISP company")
    rate = frappe.get_doc("ISP Plan", plan)
    node = frappe.get_doc("ISP Gateway", gateway)
    if not rate.enabled or rate.company != location.company or not node.enabled or node.branch != branch:
        frappe.throw("Choose a current plan and a gateway in this branch")
    if rate.access_kind == "pppoe":
        if account_mode == "auto": username, password = "kl-" + secrets.token_hex(6), secrets.token_urlsafe(24)
        if not re.fullmatch(r"[A-Za-z0-9_.@][A-Za-z0-9_.@-]{0,63}", username or "") or not isinstance(password, str) or not re.fullmatch(r"[\x21-\x7e]{12,128}", password):
            frappe.throw("Manual PPPoE requires a valid username and 12–128 non-space ASCII password characters")
    else:
        if not re.fullmatch(r"(?:[0-9a-fA-F]{2}:){5}[0-9a-fA-F]{2}", mac_address or ""):
            frappe.throw("IPoE requires a valid colon-separated MAC address")
        if int(mac_address[:2], 16) & 1 or mac_address.lower() == "00:00:00:00:00:00":
            frappe.throw("IPoE requires a unicast device MAC")
        mac_address = mac_address.lower()
        username, password = "", ""
    customer = frappe.new_doc("Customer")
    customer.flags.isp_internal = True
    customer.update({"customer_name": customer_name.strip(), "customer_type": "Individual",
                     "custom_isp_branch": branch, "custom_isp_external_key": str(uuid4())})
    customer.insert(ignore_permissions=True)
    snapshot = {field: rate.get(field) for field in ("name", "plan_name", "item", "monthly_centavos", "access_kind", "download_kbps", "upload_kbps", "due_days", "grace_days", "modified")}
    snapshot["modified"] = str(snapshot["modified"])
    sub = frappe.new_doc("ISP Subscription")
    sub.update({"company": location.company, "branch": branch, "gateway": gateway, "customer": customer.name,
                "customer_name": customer.customer_name, "plan": plan, "plan_snapshot": canonical(snapshot),
                "billing_mode": billing_mode, "billing_start": start, "account_mode": account_mode,
                "username": username, "password": password, "mac_address": mac_address or "", "ip_address": ip_address or "",
                "phone": phone or "", "address": address or "", "onboard_request_id": request_id,
                "onboard_fingerprint": fingerprint, "installation_status": "Pending", "desired_enabled": 0,
                "due_days": int(rate.due_days if rate.due_days is not None else 7), "grace_days": int(rate.grace_days or 0)})
    save_internal(sub)
    bridge.upsert(sub)  # Establishes ownership only. Never grants paid access.
    if make_work:
        from uuid import UUID, uuid5
        from .operations import create_work_order
        work_request = str(uuid5(UUID(request_id), "installation-work-order"))
        job = create_work_order(work_request, sub.name, "Installation", "Install " + customer.customer_name)
        sub.reload()
        sub.installation_work_order = sub.onboard_installation_work_order = job["work_order"]
        save_internal(sub)
    return {"subscription": sub.name, "customer": customer.name, "work_order": sub.installation_work_order, "replayed": False}


def check_configuration(sub, expected_configuration_revision=None, expected_modified=None):
    if expected_configuration_revision is not None:
        raw = str(expected_configuration_revision)
        if not raw.isdecimal() or int(raw) < 1 or int(raw) != int(sub.configuration_revision or 1):
            frappe.throw("Subscription changed. Reload before changing its configuration", frappe.TimestampMismatchError)
    elif str(sub.modified) != str(expected_modified):
        frappe.throw("Subscription changed. Reload before changing its configuration", frappe.TimestampMismatchError)


@frappe.whitelist(methods=["POST"])
def complete_installation(subscription, expected_modified=None, evidence=None, request_id=None, expected_configuration_revision=None):
    sub = billing.lock(subscription)
    access.require(sub.branch, access.OPERATE)
    if not isinstance(evidence, str) or not 10 <= len(evidence.strip()) <= 2000: frappe.throw("Record installation evidence (10–2000 characters)")
    fingerprint = None
    if request_id is not None:
        try: request_id = uuid_value(request_id)
        except (TypeError, ValueError): frappe.throw("A valid installation request UUID is required")
        token = {"configuration_revision": str(expected_configuration_revision)} if expected_configuration_revision is not None else {"modified": str(expected_modified)}
        fingerprint = digest({"actor": frappe.session.user, "subscription": sub.name, "evidence": evidence.strip(), "expected": token})
        if sub.installation_request_id == request_id:
            if sub.installation_request_fingerprint != fingerprint or sub.installation_status != "Complete":
                frappe.throw("Installation request conflicts with its original terms")
            return {"subscription": sub.name, "invoice": sub.installation_invoice, "status": public(sub), "replayed": True}
        if frappe.db.exists("ISP Subscription", {"installation_request_id": request_id}):
            frappe.throw("Installation request was already used")
    if not billing.configured(): frappe.throw("ISP integration is disabled")
    if sub.closed or sub.manual_hold: frappe.throw("Held or closed subscriptions cannot be installed")
    if expected_configuration_revision is not None: check_configuration(sub, expected_configuration_revision)
    if sub.installation_status == "Complete":
        if request_id: frappe.throw("Installation is already complete. Reload its current status")
        if sub.installation_evidence != evidence.strip(): frappe.throw("Installation was already completed with different evidence")
        return {"subscription": sub.name, "invoice": sub.installation_invoice, "status": public(sub), "replayed": True}
    if sub.installation_work_order and frappe.flags.get("isp_work_completion") != sub.installation_work_order:
        frappe.throw("Complete the linked installation work order to start billing", frappe.PermissionError)
    check_configuration(sub, expected_configuration_revision, expected_modified)
    today = getdate(now_datetime())
    if sub.billing_start and getdate(sub.billing_start) < today: sub.billing_start = today
    sub.billing_start = sub.billing_start or today
    sub.installation_status, sub.installed_at, sub.installation_evidence = "Complete", now_datetime(), evidence.strip()
    sub.installation_request_id, sub.installation_request_fingerprint = request_id, fingerprint
    save_internal(sub)
    sub, row = billing.reconcile(sub.name)
    sub.installation_invoice = row.invoice if row else None
    save_internal(sub)
    return {"subscription": sub.name, "invoice": sub.installation_invoice, "status": public(sub), "replayed": False}


@frappe.whitelist()
def subscription_status(subscription):
    sub = frappe.get_doc("ISP Subscription", subscription)
    access.require(sub.branch)
    return public(sub)


@frappe.whitelist(methods=["POST"])
def pppoe_credentials(subscription):
    """Explicit installation access; never part of a dashboard/status read model."""
    sub = frappe.get_doc("ISP Subscription", subscription)
    access.require(sub.branch, access.OPERATE)
    if sub.closed: frappe.throw("Closed subscriptions cannot reveal credentials")
    try: kind = json.loads(sub.plan_snapshot).get("access_kind")
    except (ValueError, TypeError): kind = None
    if kind != "pppoe": frappe.throw("This subscription does not use PPPoE")
    if not sub.username: frappe.throw("Subscriber identity is not available")
    password = sub.get_password("password", raise_exception=False)
    if not password: frappe.throw("Subscriber credentials are unavailable; review server configuration")
    headers = getattr(frappe.local, "response_headers", None)
    if headers is None:
        headers = frappe.local.response_headers = frappe._dict()
    headers.update({"Cache-Control": "no-store, private, max-age=0", "Pragma": "no-cache", "Expires": "0"})
    # Only the viewer and event are recorded; no username, secret or response body.
    sub.add_comment("Info", text="PPPoE credentials viewed by " + frappe.utils.escape_html(frappe.session.user))
    return {"username": sub.username, "password": password}


@frappe.whitelist(methods=["POST"])
def set_hold(subscription, expected_modified=None, held=1, reason=None, expected_configuration_revision=None):
    sub = billing.lock(subscription)
    access.require(sub.branch, access.OWNER)
    check_configuration(sub, expected_configuration_revision, expected_modified)
    if str(held) not in ("0", "1") or not reason or not 3 <= len(reason) <= 500: frappe.throw("Choose a hold state and record a reason")
    sub.manual_hold = int(held)
    sub.add_comment("Comment", text="Hold changed: " + frappe.utils.escape_html(reason))
    save_internal(sub)
    sub, _ = billing.reconcile(sub.name)
    return public(sub)


@frappe.whitelist()
def network_read(branch, kind):
    access.require(branch)
    if kind not in ("health", "gateways", "olt", "tr069", "fiber", "inventory", "support", "work"):
        frappe.throw("Unsupported network view")
    try:
        data = bridge.request(branch, "network.read", {"branch_id": frappe.db.get_value("ISP Branch", branch, "external_key"), "kind": kind})
        return {"available": True, "kind": kind, "data": data}
    except bridge.BridgeError as error:
        return {"available": False, "kind": kind, "state": str(error), "data": None}


def _directory_number(value, default, minimum, maximum):
    if value is None: return default
    text = str(value)
    if not text.isdecimal() or not minimum <= int(text) <= maximum:
        frappe.throw("Invalid directory page")
    return int(text)


@frappe.whitelist()
def directory(branch, query="", offset=0, limit=50, status="All"):
    """Paginated branch directory; ledger balances are read, never inferred as cash."""
    access.require(branch)
    offset = _directory_number(offset, 0, 0, 10000000)
    limit = _directory_number(limit, 50, 1, 100)
    if not isinstance(query, str) or len(query) > 120: frappe.throw("Search is too long")
    if status not in ("All", "installation", "active", "suspended", "overdue", "unpaid"):
        frappe.throw("Choose a supported customer filter")
    clauses, values = ["s.branch=%s"], [branch]
    if query.strip():
        clauses.append("(s.customer_name LIKE %s OR s.name LIKE %s OR s.phone LIKE %s)")
        term = "%" + query.strip().replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%"
        values.extend([term] * 3)
    outstanding = """EXISTS (SELECT 1 FROM `tabISP Billing Period` p JOIN `tabSales Invoice` i ON i.name=p.invoice
        WHERE p.subscription=s.name AND i.docstatus=1 AND i.is_return=0 AND i.outstanding_amount>0"""
    if status == "installation": clauses.append("s.installation_status='Pending' AND s.closed=0")
    elif status == "active":
        clauses.append("s.desired_enabled=1 AND s.desired_until>%s AND s.manual_hold=0 AND s.closed=0")
        values.append(now_datetime())
    elif status == "suspended":
        clauses.append("(s.manual_hold=1 OR s.closed=1 OR (s.installation_status='Complete' AND (s.desired_enabled=0 OR s.desired_until IS NULL OR s.desired_until<=%s)))")
        values.append(now_datetime())
    elif status == "unpaid": clauses.append(outstanding + ")")
    elif status == "overdue":
        clauses.append(outstanding + " AND p.due_date < %s)")
        values.append(getdate(now_datetime()))
    where = " AND ".join(clauses)
    total = frappe.db.sql("SELECT COUNT(*) FROM `tabISP Subscription` s WHERE " + where, values)[0][0]
    fields = ",".join("s.`" + field + "`" for field in PUBLIC_FIELDS + ["branch", "phone"])
    rows = frappe.db.sql("SELECT " + fields + " FROM `tabISP Subscription` s WHERE " + where +
                         " ORDER BY s.creation DESC,s.name DESC LIMIT %s OFFSET %s", values + [limit, offset], as_dict=True)
    names = [row.name for row in rows]
    invoices = {}
    if names:
        marks = ",".join(["%s"] * len(names))
        bills = frappe.db.sql("""SELECT p.subscription,p.invoice,p.due_date,p.period_start,
            i.outstanding_amount,i.grand_total FROM `tabISP Billing Period` p
            JOIN `tabSales Invoice` i ON i.name=p.invoice
            WHERE p.subscription IN (""" + marks + """) AND i.docstatus=1 AND i.is_return=0
            ORDER BY p.period_start DESC,p.name DESC""", names, as_dict=True)
        for bill in bills: invoices.setdefault(bill.subscription, []).append(bill)
    today = getdate(now_datetime())
    result = []
    for row in rows:
        item = public(row)
        bills = invoices.get(row.name, [])
        unpaid = sorted([bill for bill in bills if float(bill.outstanding_amount or 0) > 0], key=lambda bill: (getdate(bill.due_date), bill.invoice))
        item.update(branch=branch, phone=row.phone, plan_name=frappe.db.get_value("ISP Plan", row.plan, "plan_name"),
                    outstanding_amount=sum(float(b.outstanding_amount) for b in unpaid),
                    invoice=(unpaid[0] if unpaid else bills[0] if bills else {}).get("invoice"),
                    billing_status="Not billed" if not bills else "Overdue" if any(getdate(b.due_date) < today for b in unpaid) else "Due" if unpaid else "Paid")
        result.append(item)
    return {"rows": result, "offset": offset, "limit": limit, "has_more": offset + len(rows) < total,
            "total": total, "permissions": {"finance": bool(access.roles() & access.FINANCE),
            "operate": bool(access.roles() & access.OPERATE), "owner": bool(access.roles() & access.OWNER)}}


@frappe.whitelist(methods=["POST"])
def prepare_payment(subscription):
    """Open a native payment draft. Preparing it cannot post or enable access."""
    sub = frappe.get_doc("ISP Subscription", subscription)
    access.require(sub.branch, access.FINANCE)
    from erpnext.accounts.doctype.payment_entry.payment_entry import get_payment_entry
    rows = frappe.db.sql("""SELECT i.name FROM `tabSales Invoice` i JOIN `tabISP Billing Period` p ON p.invoice=i.name
        WHERE p.subscription=%s AND i.docstatus=1 AND i.is_return=0 AND i.outstanding_amount>0
        ORDER BY p.due_date,p.period_start,p.name LIMIT 1""", sub.name, as_dict=True)
    if not rows: frappe.throw("This customer has no unpaid submitted invoice")
    invoice = frappe.get_doc("Sales Invoice", rows[0].name)
    invoice.check_permission("read")
    frappe.has_permission("Payment Entry", "create", throw=True)
    account = frappe.db.get_value("ISP Branch", sub.branch, "collection_account")
    draft = get_payment_entry("Sales Invoice", invoice.name, bank_account=account or None)
    draft.custom_isp_branch = sub.branch
    return {"invoice": invoice.name, "payment_entry": draft.as_dict()}


@frappe.whitelist()
def business_dashboard(branch):
    from .business import dashboard as read_business
    return read_business(branch)
