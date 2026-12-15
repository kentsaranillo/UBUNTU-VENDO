"""Opaque, revocable invoice capabilities; no customer/admin account coupling."""
import hashlib
import ipaddress
import json
import re
import secrets
import time
from contextlib import contextmanager
from datetime import timedelta
from urllib.parse import urlsplit
import frappe
from frappe.utils import get_datetime, now_datetime
from frappe.utils.password import encrypt, decrypt
from . import payments, permissions as access
from .logic import digest, centavos, uuid_value

FIELDS = ["name", "branch", "company", "invoice", "customer", "actor", "expires_at", "revoked", "revision", "creation", "modified"]
UNAVAILABLE = {"available": False, "message": "This payment link is unavailable. Contact your provider."}


def link_query(user=None):
    return access.scoped_query("ISP Payment Link", user) if access.roles(user) & access.FINANCE else "1=0"


def document_permission(doc, user=None, ptype=None, permission_type=None):
    user = user or frappe.session.user
    return bool((ptype or permission_type or "read") in ("read", "select", "print") and access.roles(user) & access.FINANCE and doc.branch in access.branches(user))


def validate_document(doc):
    if doc.doctype == "ISP Payment Link Attempt": return
    if not doc.flags.get("isp_payment_link"): frappe.throw("Use the scoped payment-link action", frappe.PermissionError)


@contextmanager
def privileged(doc):
    old = {key: doc.flags.get(key) for key in ("isp_payment_link", "ignore_permissions")}
    doc.flags.isp_payment_link = True
    try: yield
    finally:
        for key, value in old.items():
            if value is None: doc.flags.pop(key, None)
            else: doc.flags[key] = value


def save(doc):
    with privileged(doc): return doc.insert(ignore_permissions=True) if doc.is_new() else doc.save(ignore_permissions=True)


def current_route(branch):
    names = frappe.get_all("ISP Payment Route", filters={"branch": branch, "enabled": 1}, pluck="name", limit_page_length=2)
    return frappe.get_doc("ISP Payment Route", names[0]) if len(names) == 1 else None


def issuing_base(branch):
    route = current_route(branch)
    if route and route.public_base_url:
        return payments.public_base(route.public_base_url, resolve=False)
    # Relative fragment links are safe for a private development page, but
    # cannot charge until reissued with an explicitly configured public route.
    value = frappe.conf.get("host_name") or ""
    try:
        parsed = urlsplit(value)
        host = parsed.hostname or ""
        private = host == "localhost" or host.endswith(".localhost")
        try: private = private or ipaddress.ip_address(host).is_private
        except ValueError: pass
        if private and parsed.scheme in ("http", "https") and not parsed.username and not parsed.password and not parsed.query and not parsed.fragment and parsed.path in ("", "/"):
            return value.rstrip("/")
    except ValueError: pass
    return ""


def issued(doc, replayed):
    token = decrypt(doc.token_cipher)
    return {"link": doc.name, "url": (doc.public_base_url or "") + "/isp-pay#" + token,
            "expires_at": str(doc.expires_at), "replayed": replayed,
            "public_checkout_configured": bool((doc.public_base_url or "").startswith("https://") and current_route(doc.branch))}


@frappe.whitelist(methods=["POST"])
def issue_link(invoice, request_id, ttl_days=3):
    frappe.flags.disable_traceback = True
    secure_headers()
    branch = frappe.db.get_value("Sales Invoice", invoice, "custom_isp_branch")
    if not branch: frappe.throw("Choose an ISP branch invoice")
    access.require(branch, access.FINANCE)
    try:
        request_id = uuid_value(request_id)
        if isinstance(ttl_days, bool) or not str(ttl_days).isdecimal() or not 1 <= int(ttl_days) <= 7: raise ValueError()
        ttl = int(ttl_days)
    except (ValueError, TypeError): frappe.throw("Choose a request UUID and an expiry of one to seven days")
    bill = payments.invoice_lock(invoice)
    fingerprint = digest({"invoice": invoice, "branch": branch, "actor": frappe.session.user, "ttl_days": ttl})
    prior = frappe.db.get_value("ISP Payment Link", {"request_id": request_id}, "name")
    if prior:
        doc = frappe.get_doc("ISP Payment Link", prior)
        if doc.fingerprint != fingerprint: frappe.throw("Payment-link request conflicts with its original terms")
        # Return its original capability even when expired/revoked, never extend it.
        return issued(doc, True)
    if bill.docstatus != 1 or bill.is_return or bill.currency != "PHP" or centavos(bill.grand_total) <= 0 or centavos(bill.outstanding_amount) <= 0:
        frappe.throw("Choose an unpaid submitted PHP invoice")
    token = secrets.token_urlsafe(32)
    doc = frappe.get_doc({"doctype": "ISP Payment Link", "branch": branch, "company": bill.company, "invoice": invoice,
            "customer": bill.customer, "invoice_total_centavos": centavos(bill.grand_total), "actor": frappe.session.user,
            "request_id": request_id, "fingerprint": fingerprint, "token_hash": hashlib.sha256(token.encode()).hexdigest(),
            "token_cipher": encrypt(token), "public_base_url": issuing_base(branch), "expires_at": now_datetime() + timedelta(days=ttl),
            "revoked": 0, "revision": 1})
    save(doc)
    return issued(doc, False)


@frappe.whitelist(methods=["POST"])
def revoke_link(link, expected_revision):
    branch = frappe.db.get_value("ISP Payment Link", link, "branch")
    if not branch: frappe.throw("Payment link was not found")
    access.require(branch, access.FINANCE)
    frappe.db.sql("SELECT name FROM `tabISP Payment Link` WHERE name=%s FOR UPDATE", link)
    doc = frappe.get_doc("ISP Payment Link", link)
    if doc.revoked: return {"link": doc.name, "revoked": True, "revision": doc.revision}
    if str(expected_revision) != str(doc.revision): frappe.throw("Payment link changed. Reload before revoking", frappe.TimestampMismatchError)
    doc.revoked, doc.revision = 1, doc.revision + 1
    save(doc)
    return {"link": doc.name, "revoked": True, "revision": doc.revision}


@frappe.whitelist()
def list_links(branch):
    access.require(branch, access.FINANCE)
    return {"links": frappe.get_all("ISP Payment Link", filters={"branch": branch}, fields=FIELDS, limit_page_length=200, order_by="creation desc"), "limit": 200}


def rate(token_hash=None, write=False, include_ip=True):
    """Bounded expiring Redis counters; never use plaintext capabilities as keys."""
    ip = str(getattr(frappe.local, "request_ip", None) or "unknown")
    digest_ip = hashlib.sha256((str(frappe.local.site) + ":" + ip).encode()).hexdigest()
    bucket = int(time.time()) // 60
    try:
        cache = frappe.cache
        terms = [("ip:" + digest_ip, 60 if write else 300)] if include_ip else []
        if token_hash: terms.append(("link:" + token_hash, 6 if write else 60))
        for suffix, maximum in terms:
            key = "isp-payment-cap:" + ("write:" if write else "read:") + suffix + ":" + str(bucket)
            count = cache.incr(key)
            if count == 1: cache.expire(key, 90)
            if count > maximum: return False
        return True
    except Exception: return False  # Financial creation fails closed if rate storage is unavailable.


def capability(token, lock=False, write=False):
    if not rate(write=write): return None
    if not isinstance(token, str) or not re.fullmatch(r"[A-Za-z0-9_-]{43}", token): return None
    token_hash = hashlib.sha256(token.encode()).hexdigest()
    name = frappe.db.get_value("ISP Payment Link", {"token_hash": token_hash}, "name")
    if not name or not rate(token_hash, write, False): return None
    if lock: frappe.db.sql("SELECT name FROM `tabISP Payment Link` WHERE name=%s FOR UPDATE", name)
    doc = frappe.get_doc("ISP Payment Link", name)
    if doc.revoked or get_datetime(doc.expires_at) <= now_datetime(): return None
    return doc


def invoice_for(doc, lock=False):
    bill = payments.invoice_lock(doc.invoice) if lock else frappe.get_doc("Sales Invoice", doc.invoice)
    if bill.docstatus != 1 or bill.is_return or bill.currency != "PHP" or bill.customer != doc.customer or bill.company != doc.company or bill.custom_isp_branch != doc.branch or centavos(bill.grand_total) != doc.invoice_total_centavos:
        return None
    return bill


def matching(checkout, doc, balance):
    return bool(checkout.invoice == doc.invoice and checkout.customer == doc.customer and checkout.company == doc.company and checkout.branch == doc.branch and checkout.amount_centavos == balance)


def wallet_amount(balance):
    return 100 <= balance <= 10000000


def safe_checkout(checkout, doc, balance):
    scope = checkout.invoice == doc.invoice and checkout.customer == doc.customer and checkout.company == doc.company and checkout.branch == doc.branch
    if scope and checkout.state in ("Closed", "Expired"):
        return {"state": checkout.state, "message": "The previous payment request is closed. Choose Pay online to start a new request.",
                "can_start_new_attempt": bool(wallet_amount(balance) and route_ready(doc))}
    if not matching(checkout, doc, balance): return {"state": "Review", "message": "The invoice balance changed. Contact your provider."}
    state = checkout.state
    result = {"state": state}
    if state == "Ready" and checkout.checkout_url:
        allowed_mode = checkout.mode == "Live" or bool(frappe.conf.get("kingslink_isp_test_site"))
        if not allowed_mode or not (doc.public_base_url or "").startswith("https://") or checkout.public_base_url != doc.public_base_url:
            return {"state": "Unavailable", "message": "Online payment is unavailable. Contact your provider."}
        result["checkout_url"] = payments.url(checkout.checkout_url)
    elif state in ("Submitting", "Uncertain"):
        result["message"] = "Your existing payment request is being checked. Do not start another payment."
    elif state in ("Review", "Failed", "Test Verified"):
        result["message"] = "Contact your provider to review this payment request."
    return result


def route_ready(doc):
    route = current_route(doc.branch)
    if not route or route.company != doc.company or not doc.public_base_url or doc.public_base_url != route.public_base_url or not doc.public_base_url.startswith("https://"):
        return None
    if route.mode != "Live" and not frappe.conf.get("kingslink_isp_test_site"): return None
    return route


@frappe.whitelist(allow_guest=True, methods=["POST"])
def link_status(token, request_id=None):
    frappe.flags.disable_traceback = True
    secure_headers()
    doc = capability(token)
    if not doc: return dict(UNAVAILABLE)
    bill = invoice_for(doc)
    if not bill: return dict(UNAVAILABLE)
    balance = centavos(bill.outstanding_amount)
    result = {"available": True, "invoice": bill.name, "company": doc.company, "currency": "PHP", "balance_centavos": max(0, balance),
              "due_date": str(bill.due_date), "expires_at": str(doc.expires_at), "settled": balance <= 0,
              "online_available": bool(wallet_amount(balance) and route_ready(doc)), "checkout": None}
    existing = frappe.db.get_value("ISP Checkout", {"active_invoice_key": doc.invoice}, "name")
    if existing:
        checkout = frappe.get_doc("ISP Checkout", existing)
        result["checkout"] = safe_checkout(checkout, doc, balance)
        if result["checkout"]["state"] != "Ready" or not matching(checkout, doc, balance): result["online_available"] = False
    if request_id is not None:
        try: request_id = uuid_value(request_id)
        except (ValueError, TypeError): request_id = None
        attempt = next((row for row in doc.attempts if row.request_id == request_id), None) if request_id else None
        if attempt:
            prior = attempt.checkout or frappe.db.get_value("ISP Checkout", {"request_id": request_id, "payment_link": doc.name}, "name")
            if prior:
                previous = frappe.get_doc("ISP Checkout", prior)
                result["attempt_state"] = previous.state
                if not existing: result["checkout"] = safe_checkout(previous, doc, balance)
            elif not existing:
                result["online_available"] = False
                result["checkout"] = {"state": "Uncertain", "message": "Your existing payment request is being checked. Contact your provider."}
    return result


def secure_headers():
    headers = getattr(frappe.local, "response_headers", None)
    if headers is None: headers = frappe.local.response_headers = frappe._dict()
    headers.update({"Cache-Control": "no-store, private, max-age=0", "Pragma": "no-cache", "Expires": "0", "Referrer-Policy": "no-referrer", "X-Robots-Tag": "noindex, nofollow", "X-Content-Type-Options": "nosniff"})


def _commit_result():
    # Release the core's checkout-row lock before re-entering invoice -> link
    # order. The attempt was already committed with the core's durable intent.
    frappe.db.commit()


@frappe.whitelist(allow_guest=True, methods=["POST"])
def create_link_checkout(token, request_id):
    frappe.flags.disable_traceback = True
    secure_headers()
    doc = capability(token, write=True)
    if not doc: return dict(UNAVAILABLE)
    try: request_id = uuid_value(request_id)
    except (ValueError, TypeError): return {"available": False, "message": "Reload this page before starting payment."}
    # Match native create-checkout lock order: invoice, then capability, then
    # checkout. Link revocation holds only the capability and cannot invert it.
    bill = invoice_for(doc, lock=True)
    if not bill: return dict(UNAVAILABLE)
    frappe.db.sql("SELECT name FROM `tabISP Payment Link` WHERE name=%s FOR UPDATE", doc.name)
    doc.reload()
    if doc.revoked or get_datetime(doc.expires_at) <= now_datetime(): return dict(UNAVAILABLE)
    balance = centavos(bill.outstanding_amount)
    if balance <= 0: return {"available": True, "settled": True, "balance_centavos": 0, "message": "This invoice has no remaining balance."}
    if not wallet_amount(balance): return {"available": True, "online_available": False, "message": "Contact your provider to pay this invoice balance."}
    fingerprint = digest({"link": doc.name, "invoice": doc.invoice, "actor": "Guest"})
    row = next((row for row in doc.attempts if row.request_id == request_id), None)
    foreign = frappe.db.get_value("ISP Payment Link Attempt", {"request_id": request_id}, "parent")
    if foreign and foreign != doc.name: return dict(UNAVAILABLE)
    if row and row.fingerprint != fingerprint: return dict(UNAVAILABLE)
    # An existing attempt can resume its exact intent even if checkout route
    # configuration later changes; it can never silently submit another POST.
    prior = row.checkout if row and row.checkout else frappe.db.get_value("ISP Checkout", {"request_id": request_id, "payment_link": doc.name}, "name") if row else None
    if prior:
        checkout = frappe.get_doc("ISP Checkout", prior)
        return {"available": True, "replayed": True, "checkout": safe_checkout(checkout, doc, balance)}
    existing = frappe.db.get_value("ISP Checkout", {"active_invoice_key": doc.invoice}, "name")
    if existing:
        checkout = frappe.get_doc("ISP Checkout", existing)
        if not row:
            row = doc.append("attempts", {"request_id": request_id, "fingerprint": fingerprint, "checkout": existing})
            save(doc)
        else:
            row.checkout = existing
            save(doc)
        return {"available": True, "replayed": bool(row), "checkout": safe_checkout(checkout, doc, balance)}
    route = route_ready(doc)
    if not route: return {"available": True, "online_available": False, "message": "Online payment is not available. Contact your provider."}
    if row:
        # An intent persisted before a crash must be resolved, not recreated.
        return {"available": True, "checkout": {"state": "Uncertain", "message": "Your existing payment request is being checked. Contact your provider."}}
    row = doc.append("attempts", {"request_id": request_id, "fingerprint": fingerprint})
    save(doc)
    try:
        value = payments.create_capability_checkout(request_id, doc.invoice, route.name, doc.name, doc.public_base_url + "/isp-pay#" + token)
    except Exception:
        # The private core may already have committed an intent. Never retry a
        # POST here or report a made-up failure as permission to pay again.
        return {"available": True, "checkout": {"state": "Uncertain", "message": "Payment status is being checked. Keep this page and contact your provider."}}
    _commit_result()
    bill = invoice_for(doc, lock=True)
    if not bill: return dict(UNAVAILABLE)
    frappe.db.sql("SELECT name FROM `tabISP Payment Link` WHERE name=%s FOR UPDATE", doc.name)
    doc.reload()
    current = next((entry for entry in doc.attempts if entry.request_id == request_id), None)
    if current:
        current.checkout = value["name"]
        save(doc)
    if doc.revoked or get_datetime(doc.expires_at) <= now_datetime(): return dict(UNAVAILABLE)
    checkout = frappe.get_doc("ISP Checkout", value["name"])
    return {"available": True, "replayed": bool(value.get("replayed")), "checkout": safe_checkout(checkout, doc, centavos(bill.outstanding_amount))}
