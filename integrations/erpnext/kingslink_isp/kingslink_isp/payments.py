"""PayMongo Hosted Checkout over native ERPNext Payment Entries.

Disabled until an owner configures a public HTTPS endpoint and branch keys.
No browser return, manual paid flag, or uncertain retry can credit an invoice.
"""
import base64
import hashlib
import hmac
import ipaddress
import json
import re
import socket
import time
import threading
from contextlib import contextmanager
from urllib.parse import urlsplit
from uuid import uuid4
import frappe
import http.client
import ssl
from frappe.utils import getdate, get_datetime, now_datetime
from frappe.utils.password import encrypt, decrypt
from . import permissions as access
from .logic import canonical, digest, centavos, uuid_value

TYPES = ("ISP Payment Route", "ISP Checkout", "ISP Payment Event")
CHECKOUT_FIELDS = ["name", "branch", "route", "invoice", "customer", "amount_centavos", "mode", "state", "checkout_url", "provider_session_id", "provider_payment_id", "payment_entry", "error_code", "creation", "modified"]
EVENT_FIELDS = ["name", "checkout", "event_id", "provider_session_id", "provider_payment_id", "amount_centavos", "mode", "state", "payment_entry", "error_code", "creation", "source"]
ROUTE_FIELDS = ["name", "branch", "company", "route_name", "mode", "enabled", "collection_account", "public_base_url", "revision", "modified"]


class ProviderError(Exception):
    def __init__(self, code, uncertain=False):
        self.code, self.uncertain = code, uncertain
        super().__init__(code)


def query(doctype, user=None):
    if not access.roles(user) & access.FINANCE: return "1=0"
    return access.scoped_query(doctype, user)


def route_query(user=None): return query("ISP Payment Route", user)
def checkout_query(user=None): return query("ISP Checkout", user)
def event_query(user=None): return query("ISP Payment Event", user)


def document_permission(doc, user=None, ptype=None, permission_type=None):
    user = user or frappe.session.user
    kind = ptype or permission_type or "read"
    if not access.roles(user) & access.FINANCE or doc.branch not in access.branches(user): return False
    if kind in ("read", "select", "print"): return True
    return doc.doctype == "ISP Payment Route" and bool(access.roles(user) & access.OWNER) and kind in ("create", "write")


@contextmanager
def privilege(doc):
    previous = {key: doc.flags.get(key) for key in ("isp_payment", "isp_internal", "ignore_permissions")}
    doc.flags.isp_payment = doc.flags.isp_internal = True
    try: yield
    finally:
        for key, value in previous.items():
            if value is None: doc.flags.pop(key, None)
            else: doc.flags[key] = value


def save(doc):
    with privilege(doc): return doc.insert(ignore_permissions=True) if doc.is_new() else doc.save(ignore_permissions=True)


def public_base(value, resolve=True):
    try:
        u = urlsplit(value or "")
        host = u.hostname or ""
        if u.scheme != "https" or not host or u.username or u.password or u.query or u.fragment or u.path not in ("", "/") or u.port not in (None, 443): raise ValueError()
        if not re.fullmatch(r"(?=.{1,253}$)[a-zA-Z0-9.-]+", host) or "." not in host or host.endswith((".localhost", ".local", ".invalid", ".test")): raise ValueError()
        try: ipaddress.ip_address(host)
        except ValueError: pass
        else: raise ValueError()
        if resolve:
            addresses = {row[4][0] for row in socket.getaddrinfo(host, 443, type=socket.SOCK_STREAM)}
            if not addresses or not all(ipaddress.ip_address(v).is_global for v in addresses): raise ValueError()
        return "https://" + host.lower()
    except (ValueError, TypeError, OSError): frappe.throw("Configure a public HTTPS domain for PayMongo returns and webhook delivery")


def account(name, company, branch, enforce_branch_default=True):
    row = frappe.db.get_value("Account", name, ["company", "account_currency", "is_group", "disabled", "account_type"], as_dict=True)
    if not row or row.company != company or row.account_currency != "PHP" or row.is_group or row.disabled or row.account_type not in ("Bank", "Cash"):
        frappe.throw("Choose an enabled PHP bank or cash collection account in this company")
    selected = frappe.db.get_value("ISP Branch", branch, "collection_account")
    if enforce_branch_default and selected and name != selected: frappe.throw("Use the branch collection account")


def validate_document(doc):
    if doc.doctype != "ISP Payment Route":
        if not doc.flags.get("isp_payment"): frappe.throw("Payment evidence is system generated", frappe.PermissionError)
        return
    access.require(doc.branch, access.OWNER)
    from .models import company
    company(doc.company)
    if doc.company != frappe.db.get_value("ISP Branch", doc.branch, "company"): frappe.throw("Route branch company mismatch")
    if doc.mode not in ("Test", "Live"): frappe.throw("Choose Test or Live mode")
    account(doc.collection_account, doc.company, doc.branch, enforce_branch_default=bool(doc.enabled))
    old = doc.get_doc_before_save()
    if old:
        if doc.revision != old.revision: frappe.throw("Route revision is system generated")
        if doc.branch != old.branch or doc.company != old.company: frappe.throw("Create a new route instead of changing its owner")
        if frappe.db.exists("ISP Checkout", {"route": doc.name}):
            for field in ("mode", "collection_account", "public_base_url"):
                if doc.get(field) != old.get(field): frappe.throw("Used payment routes are immutable. Create a new route to change settlement identity")
            for field in ("secret_key", "webhook_secret"):
                candidate = doc.get(field)
                dummy = isinstance(candidate, str) and doc.is_dummy_password(candidate)
                original_secret = old.get_password(field, raise_exception=False)
                if candidate not in (None, "") and not dummy and candidate != original_secret:
                    frappe.throw("Create a new payment route to rotate used credentials")
                # Frappe's native dummy mask is not a fixed number of stars.
                # Retain the database mask for blank/dummy/same-secret edits so
                # saving a used route neither erases keys nor changes revision.
                retained = old.get(field)
                if not isinstance(retained, str) or not old.is_dummy_password(retained):
                    if not original_secret: frappe.throw("Stored route credentials are unavailable")
                    retained = "*" * len(original_secret)
                doc.set(field, retained)
    if doc.enabled:
        doc.public_base_url = public_base(doc.public_base_url)
        key = doc.get_password("secret_key", raise_exception=False)
        secret = doc.get_password("webhook_secret", raise_exception=False)
        prefix = "sk_live_" if doc.mode == "Live" else "sk_test_"
        if not isinstance(key, str) or not key.startswith(prefix) or not 16 <= len(key) <= 256 or not secret or len(secret) > 256:
            frappe.throw("Configure the matching PayMongo secret key and webhook signing secret")
    doc.active_branch_key = doc.branch if doc.enabled else None
    tracked = ("route_name", "mode", "enabled", "collection_account", "public_base_url", "secret_key", "webhook_secret")
    doc.revision = int(old.revision or 1) + int(any(old.get(k) != doc.get(k) for k in tracked)) if old else 1


def provider(method, path, key, body=None):
    """Fixed TLS host, no proxy/redirect/retry and a 12-second total budget."""
    if method not in ("GET", "POST") or not re.fullmatch(r"/v2/checkout_sessions|/v1/checkout_sessions/cs_[A-Za-z0-9]+", path): raise ProviderError("PROVIDER_PATH")
    raw = canonical(body).encode() if body is not None else None
    if raw and len(raw) > 65536: raise ProviderError("REQUEST_TOO_LARGE")
    deadline = time.monotonic() + 12
    connection = http.client.HTTPSConnection("api.paymongo.com", 443, timeout=3, context=ssl.create_default_context())
    response, timer = None, None
    try:
        connection.connect()
        transport = connection.sock
        def abort():
            try: transport.shutdown(socket.SHUT_RDWR)
            except OSError: pass
        timer = threading.Timer(max(0, deadline - time.monotonic()), abort)
        timer.daemon = True
        timer.start()
        def remaining():
            seconds = deadline - time.monotonic()
            if seconds <= 0: raise TimeoutError()
            transport.settimeout(seconds)
        remaining()
        connection.request(method, path, body=raw,
            headers={"Authorization": "Basic " + base64.b64encode((key + ":").encode()).decode(), "Content-Type": "application/json", "Accept": "application/json"})
        remaining()
        response = connection.getresponse()
        if response.status < 200 or response.status >= 300:
            raise ProviderError("PROVIDER_HTTP_" + str(response.status), uncertain=method == "POST" and (response.status >= 500 or response.status < 400))
        chunks, size = [], 0
        while True:
            remaining()
            chunk = response.read1(16384)  # One read, not an indefinitely filled chunk.
            if not chunk: break
            size += len(chunk)
            if size > 1048576: raise ProviderError("PROVIDER_RESPONSE_LIMIT", uncertain=method == "POST")
            chunks.append(chunk)
        try: result = json.loads(b"".join(chunks))
        except (ValueError, UnicodeError): raise ProviderError("PROVIDER_JSON", uncertain=method == "POST") from None
        if not isinstance(result, dict): raise ProviderError("PROVIDER_JSON", uncertain=method == "POST")
        return result
    except (OSError, http.client.HTTPException):
        raise ProviderError("PROVIDER_UNAVAILABLE", uncertain=method == "POST") from None
    finally:
        if timer is not None: timer.cancel()
        if response is not None: response.close()
        connection.close()


def url(value):
    try:
        u = urlsplit(value or "")
        if u.scheme != "https" or u.hostname != "checkout.paymongo.com" or u.username or u.password or u.port not in (None, 443) or len(value) > 2000: raise ValueError()
        return value
    except (TypeError, ValueError): raise ProviderError("UNTRUSTED_CHECKOUT_URL", True) from None


def resource(value):
    data = value.get("data") if isinstance(value, dict) else None
    if not isinstance(data, dict) or not re.fullmatch(r"cs_[A-Za-z0-9]+", str(data.get("id", ""))) or data.get("type") != "checkout_session" or not isinstance(data.get("attributes"), dict):
        raise ProviderError("SESSION_INVALID")
    return data


def checkout_public(doc):
    result = {key: doc.get(key) for key in CHECKOUT_FIELDS}
    if doc.payment_entry: result["payment_docstatus"] = frappe.db.get_value("Payment Entry", doc.payment_entry, "docstatus")
    return result


def _commit_intent():
    # This is the deliberate transaction boundary: a process crash after POST
    # can never erase the fact that this logical charge attempt was submitted.
    frappe.db.commit()


def invoice_lock(name):
    if not frappe.db.sql("SELECT name FROM `tabSales Invoice` WHERE name=%s FOR UPDATE", name): frappe.throw("Invoice was not found")
    return frappe.get_doc("Sales Invoice", name)


@frappe.whitelist()
def dashboard(branch):
    access.require(branch, access.FINANCE)
    return {"routes": frappe.get_all("ISP Payment Route", filters={"branch": branch}, fields=ROUTE_FIELDS, limit_page_length=100),
            "checkouts": frappe.get_all("ISP Checkout", filters={"branch": branch}, fields=CHECKOUT_FIELDS, limit_page_length=200, order_by="creation desc"),
            "events": frappe.get_all("ISP Payment Event", filters={"branch": branch}, fields=EVENT_FIELDS, limit_page_length=200, order_by="creation desc"),
            "permissions": {"configure": bool(access.roles() & access.OWNER), "checkout": True}, "limits": {"routes": 100, "checkouts": 200, "events": 200}}


@frappe.whitelist()
def checkout_status(checkout):
    doc = frappe.get_doc("ISP Checkout", checkout)
    access.require(doc.branch, access.FINANCE)
    return checkout_public(doc)


@frappe.whitelist(methods=["POST"])
def create_checkout(request_id, invoice, route):
    return _create_checkout(request_id, invoice, route)


def _create_checkout(request_id, invoice, route, payment_link=None, customer_return_url=None, initiating_actor=None):
    branch = frappe.db.get_value("Sales Invoice", invoice, "custom_isp_branch")
    if not branch: frappe.throw("Choose an ISP branch invoice")
    access.require(branch, access.FINANCE)
    try: request_id = uuid_value(request_id)
    except (ValueError, TypeError): frappe.throw("A checkout request UUID is required")
    bill = invoice_lock(invoice)
    actor = initiating_actor or frappe.session.user
    terms = {"actor": actor, "branch": branch, "invoice": invoice, "route": route}
    if payment_link is not None: terms["payment_link"] = payment_link
    fingerprint = digest(terms)
    existing = frappe.db.get_value("ISP Checkout", {"request_id": request_id}, "name")
    if existing:
        prior = frappe.get_doc("ISP Checkout", existing)
        if prior.fingerprint != fingerprint: frappe.throw("Checkout request conflicts with its original terms")
        return {**checkout_public(prior), "replayed": True}
    if bill.docstatus != 1 or bill.is_return or bill.currency != "PHP" or centavos(bill.outstanding_amount) < 100:
        frappe.throw("Choose an unpaid submitted PHP invoice of at least PHP 1")
    if frappe.db.exists("ISP Checkout", {"active_invoice_key": invoice}): frappe.throw("This invoice already has an open or uncertain checkout. Reconcile its existing request")
    config = frappe.get_doc("ISP Payment Route", route)
    if config.branch != branch or config.company != bill.company or not config.enabled: frappe.throw("Choose an enabled payment route for this branch")
    account(config.collection_account, bill.company, branch)
    amount = centavos(bill.outstanding_amount)
    if amount > 10000000: frappe.throw("This wallet checkout supports amounts up to PHP 100,000")
    doc = frappe.get_doc({"doctype": "ISP Checkout", "checkout_id": str(uuid4()), "branch": branch, "company": bill.company, "route": route,
                         "invoice": invoice, "customer": bill.customer, "amount_centavos": amount, "mode": config.mode,
                         "collection_account": config.collection_account, "request_id": request_id, "actor": actor, "payment_link": payment_link,
                         "fingerprint": fingerprint, "state": "Submitting", "active_invoice_key": invoice,
                         "public_base_url": config.public_base_url,
                         "credential_cipher": encrypt(canonical({"key": config.get_password("secret_key"), "webhook_secret": config.get_password("webhook_secret")}))})
    save(doc)
    _commit_intent()
    body = {"data": {"attributes": {"line_items": [{"name": "ISP invoice " + invoice, "amount": amount, "currency": "PHP", "quantity": 1}],
            "payment_method_types": ["gcash", "paymaya"], "reference_number": "KISP:" + doc.name,
            "success_url": customer_return_url or config.public_base_url + "/app/isp-dashboard", "cancel_url": customer_return_url or config.public_base_url + "/app/isp-dashboard",
            "send_email_receipt": False, "show_description": False, "show_line_items": True}}}
    try:
        result = resource(provider("POST", "/v2/checkout_sessions", json.loads(decrypt(doc.credential_cipher))["key"], body))
        attributes = result["attributes"]
        link = url(attributes.get("checkout_url"))
        if attributes.get("livemode") is not (doc.mode == "Live") or attributes.get("reference_number", "KISP:" + doc.name) != "KISP:" + doc.name:
            raise ProviderError("SESSION_TERMS_MISMATCH", True)
    except ProviderError as error:
        frappe.db.sql("SELECT name FROM `tabISP Checkout` WHERE name=%s FOR UPDATE", doc.name)
        doc.reload()
        if doc.state == "Submitting":
            uncertain = error.uncertain or error.code in ("SESSION_INVALID", "PROVIDER_JSON", "UNTRUSTED_CHECKOUT_URL")
            doc.state, doc.error_code = "Uncertain" if uncertain else "Failed", error.code
            # Even a definite rejection is retained; no automatic new charge.
            save(doc)
        return {**checkout_public(doc), "replayed": False}
    # An early signed webhook can bind/allocate while create HTTP is in flight.
    frappe.db.sql("SELECT name FROM `tabISP Checkout` WHERE name=%s FOR UPDATE", doc.name)
    doc.reload()
    if doc.provider_session_id and doc.provider_session_id != result["id"]:
        if doc.state != "Paid": doc.state = "Review"
        doc.error_code = "SESSION_BINDING_CONFLICT"
    else:
        doc.provider_session_id = result["id"]
        if doc.state == "Submitting": doc.state, doc.checkout_url = "Ready", link
    save(doc)
    return {**checkout_public(doc), "replayed": False}


def create_capability_checkout(request_id, invoice, route, payment_link, return_url):
    """Private, fixed-scope bridge. Never whitelist or expose these arguments."""
    doc = frappe.get_doc("ISP Payment Link", payment_link)
    config = frappe.get_doc("ISP Payment Route", route)
    parsed = urlsplit(return_url or "")
    if (doc.invoice != invoice or doc.revoked or get_datetime(doc.expires_at) <= now_datetime()
            or config.branch != doc.branch or config.company != doc.company or not config.enabled
            or config.public_base_url != doc.public_base_url or not doc.public_base_url.startswith("https://")
            or (parsed.scheme + "://" + parsed.netloc) != doc.public_base_url
            or parsed.path != "/isp-pay" or parsed.query or not re.fullmatch(r"[A-Za-z0-9_-]{43}", parsed.fragment)
            or hashlib.sha256(parsed.fragment.encode()).hexdigest() != doc.token_hash):
        frappe.throw("Payment capability is unavailable", frappe.PermissionError)
    with trusted_allocator():
        return _create_checkout(request_id, invoice, route, payment_link=doc.name,
                                customer_return_url=return_url, initiating_actor="Guest")


def verify_signature(raw, header, secret, mode, now=None):
    if not isinstance(secret, str) or not secret or not isinstance(raw, bytes) or len(raw) > 1048576 or not isinstance(header, str) or len(header) > 500: frappe.throw("Invalid payment signature", frappe.AuthenticationError)
    try:
        entries = [part.strip().split("=", 1) for part in header.split(",")]
        parts = dict(entries)
        if len(parts) != len(entries) or set(parts) - {"t", "te", "li"}: raise ValueError()
        timestamp = parts.get("t", "")
        supplied = parts.get("li" if mode == "Live" else "te", "")
        if not timestamp.isdecimal() or abs((time.time() if now is None else now) - int(timestamp)) > 300 or not re.fullmatch(r"[0-9a-f]{64}", supplied): raise ValueError()
        expected = hmac.new(secret.encode(), timestamp.encode() + b"." + raw, hashlib.sha256).hexdigest()
        if not hmac.compare_digest(expected, supplied): raise ValueError()
    except (ValueError, TypeError): frappe.throw("Invalid payment signature", frappe.AuthenticationError)


def normalize(value):
    if not isinstance(value, dict) or not isinstance(value.get("data"), dict): raise ProviderError("EVENT_ENVELOPE")
    data = value.get("data", {})
    if isinstance(data.get("attributes"), dict):
        envelope = data["attributes"]
        event_id = data.get("id")
    else:
        envelope = data
        event_id = value.get("id")
    if envelope.get("type") != "checkout_session.payment.paid" or not isinstance(envelope.get("livemode"), bool): raise ProviderError("EVENT_TYPE_OR_MODE")
    session = resource({"data": envelope.get("data")})
    payments = session["attributes"].get("payments")
    if not isinstance(payments, list): raise ProviderError("PAYMENT_MISSING")
    paid = [p for p in payments if isinstance(p, dict) and isinstance(p.get("attributes"), dict) and p["attributes"].get("status") == "paid"]
    if len(paid) != 1 or not re.fullmatch(r"pay_[A-Za-z0-9]+", str(paid[0].get("id", ""))): raise ProviderError("PAYMENT_AMBIGUOUS")
    payment, attrs = paid[0], paid[0]["attributes"]
    if attrs.get("disputed") or attrs.get("refunds"): raise ProviderError("PAYMENT_REFUND_OR_DISPUTE")
    amount = attrs.get("amount")
    if isinstance(amount, bool) or not isinstance(amount, int) or amount <= 0 or attrs.get("currency") != "PHP": raise ProviderError("PAYMENT_AMOUNT_OR_CURRENCY")
    for attributes in (session["attributes"], attrs):
        if "livemode" in attributes and attributes["livemode"] is not envelope["livemode"]: raise ProviderError("PAYMENT_MODE")
    if not event_id: event_id = "derived_" + hashlib.sha256((session["id"] + ":" + payment["id"]).encode()).hexdigest()
    if not isinstance(event_id, str) or len(event_id) > 160: raise ProviderError("EVENT_ID")
    reference = session["attributes"].get("reference_number", "")
    if not isinstance(reference, str) or not reference.startswith("KISP:"): raise ProviderError("REFERENCE_MISSING")
    try: checkout = uuid_value(reference[5:])
    except (ValueError, TypeError): raise ProviderError("REFERENCE_INVALID") from None
    return {"event_id": event_id, "checkout": checkout, "session": session["id"], "payment": payment["id"], "amount": amount,
            "mode": "Live" if envelope["livemode"] else "Test"}


def ingest(route, raw, header):
    config = frappe.get_doc("ISP Payment Route", route)
    verify_signature(raw, header, config.get_password("webhook_secret"), config.mode)
    try: claim = normalize(json.loads(raw))
    except (ValueError, TypeError, ProviderError): frappe.throw("Invalid payment event", frappe.ValidationError)
    checkout = frappe.get_doc("ISP Checkout", claim["checkout"])
    if checkout.route != route or checkout.mode != claim["mode"]: frappe.throw("Payment route mismatch", frappe.AuthenticationError)
    frappe.db.sql("SELECT name FROM `tabISP Checkout` WHERE name=%s FOR UPDATE", checkout.name)
    key = hashlib.sha256((route + ":" + claim["event_id"]).encode()).hexdigest()
    existing = frappe.db.get_value("ISP Payment Event", {"event_key": key}, "name")
    body_hash = hashlib.sha256(raw).hexdigest()
    if existing:
        event = frappe.get_doc("ISP Payment Event", existing)
        if event.raw_hash != body_hash:
            event.error_code = "EVENT_BODY_CONFLICT"
            if event.state != "Allocated": event.state = "Review"
            save(event)
        return event
    event = frappe.get_doc({"doctype": "ISP Payment Event", "branch": checkout.branch, "company": checkout.company, "route": route,
                           "checkout": checkout.name, "event_key": key, "event_id": claim["event_id"], "raw_hash": body_hash,
                           "provider_session_id": claim["session"], "provider_payment_id": claim["payment"], "amount_centavos": claim["amount"],
                           "mode": claim["mode"], "state": "Received", "source": "Webhook"})
    return save(event)


@frappe.whitelist(allow_guest=True, methods=["POST"])
def webhook(route):
    # Do not accept a parsed request dictionary as financial evidence.
    frappe.flags.disable_traceback = True
    raw = frappe.request.get_data(cache=True)
    event = ingest(route, raw, frappe.get_request_header("Paymongo-Signature"))
    if event.state in ("Received", "Retry"):
        frappe.enqueue("kingslink_isp.payments.process_event", event=event.name, enqueue_after_commit=True)
    return {"accepted": True}


def review(checkout, event, code):
    event.state, event.error_code = "Review", code
    checkout.error_code = code
    if checkout.state != "Paid": checkout.state = "Review"
    save(event)
    save(checkout)
    return {"state": "Review", "error_code": code}


@contextmanager
def trusted_allocator():
    """Only the private worker enters this after full financial proof checks."""
    original = frappe.session.user
    try:
        frappe.set_user("Administrator")
        yield
    finally:
        frappe.set_user(original)


def process_event(event):
    evidence = frappe.get_doc("ISP Payment Event", event)
    if evidence.state in ("Allocated", "Review", "Test Verified"): return {"state": evidence.state, "payment_entry": evidence.payment_entry}
    checkout = frappe.get_doc("ISP Checkout", evidence.checkout)
    try:
        live = resource(provider("GET", "/v1/checkout_sessions/" + evidence.provider_session_id, json.loads(decrypt(checkout.credential_cipher))["key"]))
    except ProviderError as error:
        evidence.state, evidence.error_code = "Retry", error.code
        save(evidence)
        return {"state": "Retry"}
    attrs = live["attributes"]
    try:
        proof = normalize({"data": {"id": evidence.event_id, "attributes": {"type": "checkout_session.payment.paid", "livemode": checkout.mode == "Live", "data": live}}})
    except ProviderError:
        return review(checkout, evidence, "PROVIDER_PAYMENT_INVALID")
    invoice = invoice_lock(checkout.invoice)
    frappe.db.sql("SELECT name FROM `tabISP Checkout` WHERE name=%s FOR UPDATE", checkout.name)
    checkout.reload()
    frappe.db.sql("SELECT name FROM `tabISP Payment Event` WHERE name=%s FOR UPDATE", evidence.name)
    evidence.reload()
    if evidence.state in ("Allocated", "Review", "Test Verified"):
        return {"state": evidence.state, "payment_entry": evidence.payment_entry}
    if checkout.state == "Closed" and evidence.source != "Provider Read":
        return review(checkout, evidence, "CLOSED_CHECKOUT_FUNDS")
    if checkout.state == "Review" and evidence.source != "Provider Read":
        return review(checkout, evidence, "CHECKOUT_REVIEW_REQUIRED")
    if checkout.provider_session_id and checkout.provider_session_id != live["id"]: return review(checkout, evidence, "SESSION_BINDING_CONFLICT")
    if attrs.get("livemode") is not (checkout.mode == "Live") or proof["checkout"] != checkout.name or proof["session"] != evidence.provider_session_id or proof["payment"] != evidence.provider_payment_id or proof["amount"] != evidence.amount_centavos or proof["amount"] != checkout.amount_centavos:
        return review(checkout, evidence, "PAYMENT_TERMS_MISMATCH")
    checkout.provider_session_id = live["id"]
    existing = frappe.db.get_value("ISP Checkout", {"provider_payment_id": proof["payment"]}, "name")
    if existing and existing != checkout.name: return review(checkout, evidence, "PAYMENT_ALREADY_BOUND")
    if checkout.provider_payment_id and checkout.provider_payment_id != proof["payment"]: return review(checkout, evidence, "PAYMENT_BINDING_CONFLICT")
    if checkout.payment_entry:
        evidence.state, evidence.payment_entry = "Allocated", checkout.payment_entry
        save(evidence)
        return {"state": "Allocated", "payment_entry": checkout.payment_entry}
    checkout.provider_payment_id = proof["payment"]
    # Reserve provider funds globally before inserting any native receipt.
    frappe.db.savepoint("isp_payment_binding")
    try: save(checkout)
    except Exception as error:
        duplicate = isinstance(error, (frappe.DuplicateEntryError, frappe.UniqueValidationError)) or (getattr(error, "args", ()) and error.args[0] == 1062)
        if not duplicate: raise
        frappe.db.rollback(save_point="isp_payment_binding")
        checkout.provider_payment_id = None
        return review(checkout, evidence, "PAYMENT_ALREADY_BOUND")
    if invoice.docstatus != 1 or invoice.is_return or invoice.currency != "PHP" or invoice.customer != checkout.customer or invoice.company != checkout.company or invoice.custom_isp_branch != checkout.branch or centavos(invoice.outstanding_amount) != checkout.amount_centavos:
        return review(checkout, evidence, "INVOICE_BALANCE_OR_SCOPE_CHANGED")
    if checkout.mode == "Test" and not frappe.conf.get("kingslink_isp_test_site"):
        checkout.state, evidence.state = "Test Verified", "Test Verified"
        save(checkout)
        save(evidence)
        return {"state": "Test Verified"}
    try: account(checkout.collection_account, checkout.company, checkout.branch, enforce_branch_default=False)
    except frappe.ValidationError: return review(checkout, evidence, "FROZEN_ACCOUNT_UNAVAILABLE")
    from erpnext.accounts.doctype.payment_entry.payment_entry import get_payment_entry
    frappe.db.savepoint("isp_verified_allocation")
    try:
        with trusted_allocator():
            payment = get_payment_entry("Sales Invoice", invoice.name, party_amount=checkout.amount_centavos / 100, bank_account=checkout.collection_account)
            payment.custom_isp_branch = checkout.branch
            payment.reference_no, payment.reference_date = proof["payment"], getdate(now_datetime())
            with privilege(payment):
                payment.insert(ignore_permissions=True)
                payment.submit()
    except Exception:
        # No provider body, credentials, financial draft or exception stack is
        # logged. Roll back a partial native posting but retain verified funds.
        frappe.db.rollback(save_point="isp_verified_allocation")
        checkout.reload()
        evidence.reload()
        return review(checkout, evidence, "NATIVE_ALLOCATION_FAILED")
    checkout.state, checkout.payment_entry = "Paid", payment.name
    evidence.state, evidence.payment_entry = "Allocated", payment.name
    save(checkout)
    save(evidence)
    return {"state": "Allocated", "payment_entry": payment.name}


@frappe.whitelist(methods=["POST"])
def close_rejected_checkout(checkout, expected_modified, reason):
    doc = frappe.get_doc("ISP Checkout", checkout)
    access.require(doc.branch, access.FINANCE)
    bill = invoice_lock(doc.invoice)
    bill.check_permission("read")
    frappe.db.sql("SELECT name FROM `tabISP Checkout` WHERE name=%s FOR UPDATE", doc.name)
    doc.reload()
    if bill.custom_isp_branch != doc.branch or bill.company != doc.company or bill.customer != doc.customer:
        frappe.throw("Checkout invoice ownership changed")
    if doc.state == "Closed": return checkout_public(doc)
    if str(doc.modified) != str(expected_modified): frappe.throw("Checkout changed. Reload before closing", frappe.TimestampMismatchError)
    if not isinstance(reason, str) or not 8 <= len(reason.strip()) <= 1000 or re.search(r"[\x00-\x1f\x7f]", reason):
        frappe.throw("Record a closure reason (8–1000 characters)")
    allowed = {"PROVIDER_HTTP_" + str(code) for code in (400, 401, 403, 404, 405, 415, 422)}
    if doc.state != "Failed" or doc.error_code not in allowed or any((doc.provider_session_id, doc.provider_payment_id, doc.payment_entry)) or doc.active_invoice_key != doc.invoice:
        frappe.throw("Only a definitive rejection without provider or receipt evidence can be closed locally")
    # Current locking read, not an earlier snapshot: any authenticated evidence
    # blocks local release even if the provider session has not yet been bound.
    if frappe.db.sql("SELECT name FROM `tabISP Payment Event` WHERE checkout=%s LIMIT 1 FOR UPDATE", doc.name):
        frappe.throw("Payment evidence exists. Reconcile this attempt instead")
    original = doc.error_code
    doc.state, doc.active_invoice_key = "Closed", None
    save(doc)
    from frappe.utils import escape_html
    doc.add_comment("Info", "Locally closed rejected checkout; no provider expiry claimed. Original rejection: " +
                    escape_html(original) + ". By " + escape_html(frappe.session.user) + ". Reason: " + escape_html(reason.strip()))
    return checkout_public(doc)


@frappe.whitelist(methods=["POST"])
def reconcile_checkout(checkout, provider_session_id=None, request_id=None):
    doc = frappe.get_doc("ISP Checkout", checkout)
    access.require(doc.branch, access.FINANCE)
    session_id = doc.provider_session_id or provider_session_id
    if not re.fullmatch(r"cs_[A-Za-z0-9]+", str(session_id or "")): frappe.throw("A provider session ID is required to reconcile this uncertain request")
    live = resource(provider("GET", "/v1/checkout_sessions/" + session_id, json.loads(decrypt(doc.credential_cipher))["key"]))
    if live["attributes"].get("reference_number") != "KISP:" + doc.name or live["attributes"].get("livemode") is not (doc.mode == "Live"): frappe.throw("Provider session does not match this checkout")
    frappe.db.sql("SELECT name FROM `tabISP Checkout` WHERE name=%s FOR UPDATE", doc.name)
    doc.reload()
    if doc.provider_session_id and doc.provider_session_id != live["id"]: frappe.throw("Checkout already has a different provider session")
    doc.provider_session_id = live["id"]
    if live["attributes"].get("status") == "expired" and not any(p.get("attributes", {}).get("status") == "paid" for p in live["attributes"].get("payments", [])):
        if not doc.payment_entry: doc.state, doc.active_invoice_key = "Expired", None
        save(doc)
        return checkout_public(doc)
    # Reconciliation can observe proof, but never accepts a staff paid flag.
    try: claim = normalize({"data": {"attributes": {"type": "checkout_session.payment.paid", "livemode": doc.mode == "Live", "data": live}}})
    except ProviderError:
        save(doc)
        return checkout_public(doc)
    try: attempt = uuid_value(request_id) if request_id is not None else str(uuid4())
    except (TypeError, ValueError): frappe.throw("Use a valid reconciliation request UUID")
    # Every deliberate reconciliation is an audited attempt. Reusing a terminal
    # derived payment event would make a repaired native configuration impossible
    # to retry. The checkout/payment uniqueness still permits only one receipt.
    claim["event_id"] = "reconcile_" + attempt
    key = hashlib.sha256((doc.route + ":" + claim["event_id"]).encode()).hexdigest()
    name = frappe.db.get_value("ISP Payment Event", {"event_key": key}, "name")
    if name:
        prior = frappe.get_doc("ISP Payment Event", name)
        if prior.checkout != doc.name or prior.provider_session_id != claim["session"] or prior.provider_payment_id != claim["payment"] or prior.amount_centavos != claim["amount"] or prior.owner != frappe.session.user:
            frappe.throw("Reconciliation request conflicts with its original terms")
    if not name:
        event = frappe.get_doc({"doctype": "ISP Payment Event", "branch": doc.branch, "company": doc.company, "route": doc.route,
                 "checkout": doc.name, "event_key": key, "event_id": claim["event_id"], "provider_session_id": claim["session"],
                 "provider_payment_id": claim["payment"], "amount_centavos": claim["amount"], "mode": doc.mode, "state": "Received", "source": "Provider Read"})
        save(event)
        name = event.name
    save(doc)
    frappe.enqueue("kingslink_isp.payments.process_event", event=name, enqueue_after_commit=True)
    return checkout_public(doc)


def tick():
    """Retry verified-event reads only; never re-submit a charge/uncertain POST."""
    names = frappe.get_all("ISP Payment Event", filters={"state": ["in", ["Received", "Retry"]]},
                           pluck="name", limit_page_length=20, order_by="modified asc")
    for name in names:
        frappe.enqueue("kingslink_isp.payments.process_event", event=name, job_id="isp-pay-event-" + name,
                       deduplicate=True, enqueue_after_commit=True)
    return {"queued": len(names)}
