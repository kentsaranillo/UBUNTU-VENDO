"""Opt-in signed, bounded server-to-server bridge. No general URL proxy."""
import hashlib
import hmac
import ipaddress
import json
import re
import secrets
import time
from datetime import timedelta, timezone
from zoneinfo import ZoneInfo
from urllib.parse import urlsplit
from uuid import uuid4
import requests
import frappe
from frappe.utils import get_datetime, now_datetime
from frappe.utils.password import encrypt, decrypt, get_encryption_key
from .logic import canonical, signature
from .models import save_internal


class BridgeError(Exception):
    pass


def destination(value):
    try:
        u = urlsplit(value)
        address = ipaddress.ip_address(u.hostname)
        if u.username or u.password or u.query or u.fragment or u.path not in ("", "/"):
            raise ValueError()
        if address.is_link_local or address.is_multicast or address.is_unspecified:
            raise ValueError()
        if u.scheme == "http" and not address.is_loopback:
            raise ValueError()
        if u.scheme not in ("https", "http") or not (address.is_private or address.is_loopback):
            raise ValueError()
        if u.port is not None and not 1 <= u.port <= 65535:
            raise ValueError()
        return value.rstrip("/") + "/api/erpnext-bridge/v1/request"
    except (ValueError, TypeError):
        raise BridgeError("BRIDGE_DESTINATION_INVALID") from None


def configuration(branch):
    settings = frappe.get_single("ISP Settings")
    if not settings.enabled:
        raise BridgeError("BRIDGE_DISABLED")
    local = frappe.get_doc("ISP Branch", branch)
    selected = local if local.bridge_key_id else settings
    if selected is settings and settings.bridge_branch != branch:
        raise BridgeError("BRIDGE_BRANCH_NOT_CONFIGURED")
    secret = selected.get_password("bridge_secret", raise_exception=False)
    if not secret or not 32 <= len(secret.encode()) <= 256 or not re.fullmatch(r"[\x20-\x7e]+", secret):
        raise BridgeError("BRIDGE_SECRET_NOT_CONFIGURED")
    if not re.fullmatch(r"[A-Za-z0-9_.-]{1,64}", selected.bridge_key_id or ""):
        raise BridgeError("BRIDGE_KEY_INVALID")
    return selected, secret


def request(branch, operation, payload, request_id=None):
    selected, secret = configuration(branch)
    request_id = request_id or str(uuid4())
    raw = canonical({"request_id": request_id, "operation": operation, "payload": payload}).encode()
    if len(raw) > 64 * 1024:
        raise BridgeError("BRIDGE_BODY_TOO_LARGE")
    timestamp, nonce = str(int(time.time())), secrets.token_hex(16)
    headers = {"content-type": "application/json", "x-isp-key-id": selected.bridge_key_id,
               "x-isp-timestamp": timestamp, "x-isp-nonce": nonce,
               "x-isp-signature": signature(secret, raw, timestamp, nonce)}
    try:
        started = time.monotonic()
        with requests.Session() as session:
            session.trust_env = False
            with session.post(destination(selected.bridge_url), data=raw, headers=headers,
                              timeout=(3, 4), allow_redirects=False, stream=True,
                              verify=selected.bridge_ca_path or True) as response:
                if response.status_code != 200:
                    raise BridgeError("BRIDGE_HTTP_" + str(response.status_code))
                content = bytearray()
                for chunk in response.iter_content(16384):
                    if time.monotonic() - started > 8:
                        raise BridgeError("BRIDGE_RESULT_UNCONFIRMED")
                    content.extend(chunk)
                    if len(content) > 2 * 1024 * 1024:
                        raise BridgeError("BRIDGE_RESPONSE_TOO_LARGE")
                value = json.loads(content)
                if not isinstance(value, dict) or value.get("ok") is not True or value.get("request_id") != request_id:
                    raise BridgeError("BRIDGE_RESPONSE_INVALID")
                return value.get("data") or {}
    except BridgeError:
        raise
    except (requests.RequestException, ValueError, TypeError):
        raise BridgeError("BRIDGE_RESULT_UNCONFIRMED") from None


def queue(subscription, operation, payload, sequence=0):
    """Called inside the source transaction. Cipher text only is persisted."""
    raw = canonical(payload)
    row = frappe.new_doc("ISP Outbox")
    row.update({"request_id": str(uuid4()), "subscription": subscription.name, "branch": subscription.branch,
                "operation": operation, "sequence": sequence, "payload_cipher": encrypt(raw),
                "payload_hash": hmac.new(get_encryption_key().encode(), raw.encode(), hashlib.sha256).hexdigest(), "state": "Pending",
                "next_attempt_at": now_datetime()})
    save_internal(row)
    wake()
    return row


def wake():
    frappe.enqueue("kingslink_isp.bridge.dispatch", queue="long", enqueue_after_commit=True)


def upsert(subscription):
    from .logic import uuid_value
    snapshot = json.loads(subscription.plan_snapshot)
    customer_key = frappe.db.get_value("Customer", subscription.customer, "custom_isp_external_key")
    payload = {"branch_id": uuid_value(frappe.db.get_value("ISP Branch", subscription.branch, "external_key")),
               "external_customer_key": uuid_value(customer_key), "external_service_key": uuid_value(subscription.external_key),
               "customer": {"name": subscription.customer_name, "reference": "ERP:" + customer_key,
                            "phone": subscription.phone or "", "address": " ".join((subscription.address or "").split())},
               "service": {"name": snapshot["plan_name"], "access_kind": snapshot["access_kind"],
                           "username": subscription.username or "", "password": subscription.get_password("password", raise_exception=False) or "",
                           "mac_address": subscription.mac_address or "", "ip_address": subscription.ip_address or "",
                           "download_kbps": snapshot["download_kbps"], "upload_kbps": snapshot["upload_kbps"],
                           "gateway_id": uuid_value(frappe.db.get_value("ISP Gateway", subscription.gateway, "external_key"))}}
    return queue(subscription, "subscriber.upsert", payload)


def dispatch():
    if not frappe.db.get_single_value("ISP Settings", "enabled"):
        return
    names = frappe.get_all("ISP Outbox", filters={"state": "Pending", "next_attempt_at": ["<=", now_datetime()]},
                           fields=["name", "subscription"], order_by="creation asc", limit_page_length=10)
    for candidate in names:
        try:
            # A single lock orders both upsert and versioned grants for this service.
            frappe.db.sql("SELECT name FROM `tabISP Subscription` WHERE name=%s FOR UPDATE", candidate.subscription)
            row = frappe.get_doc("ISP Outbox", candidate.name)
            previous = frappe.db.sql("SELECT name FROM `tabISP Outbox` WHERE subscription=%s AND creation<%s AND state NOT IN ('Delivered','Superseded') LIMIT 1",
                                     (row.subscription, row.creation))
            if row.state != "Pending" or previous:
                frappe.db.commit()
                continue
            if row.operation == "subscriber.entitlement" and frappe.db.exists("ISP Outbox", {"subscription": row.subscription, "operation": "subscriber.upsert", "state": ["!=", "Delivered"]}):
                frappe.db.commit()
                continue
            if row.operation == "subscriber.entitlement":
                from .billing import reconcile
                latest, _ = reconcile(row.subscription)
                if row.sequence != latest.desired_sequence:
                    row.state = "Superseded"
                    save_internal(row)
                    frappe.db.commit()
                    continue
            raw = decrypt(row.payload_cipher)
            if not hmac.compare_digest(hmac.new(get_encryption_key().encode(), raw.encode(), hashlib.sha256).hexdigest(), row.payload_hash):
                raise BridgeError("BRIDGE_PAYLOAD_INTEGRITY")
            request(row.branch, row.operation, json.loads(raw), row.request_id)
            row.state, row.delivered_at, row.last_error = "Delivered", now_datetime(), ""
            save_internal(row)
            frappe.db.commit()
            frappe.enqueue("kingslink_isp.bridge.status_job", subscription=row.subscription, queue="short")
        except Exception as error:
            frappe.db.rollback()
            # Never persist requests exception text, body, headers, passwords or traces.
            row = frappe.get_doc("ISP Outbox", candidate.name)
            row.attempts = int(row.attempts or 0) + 1
            row.last_error = str(error) if isinstance(error, BridgeError) else "BRIDGE_DELIVERY_FAILED"
            row.next_attempt_at = now_datetime() + timedelta(seconds=min(3600, 30 * 2 ** min(row.attempts, 7)))
            save_internal(row)
            frappe.db.commit()


def refresh_status(subscription):
    branch_id = frappe.db.get_value("ISP Branch", subscription.branch, "external_key")
    value = request(subscription.branch, "subscriber.status", {"branch_id": branch_id, "external_service_key": subscription.external_key})
    desired, observed, activation = value.get("desired") or {}, value.get("observed") or {}, value.get("activation") or {}
    current = desired.get("sequence") == subscription.desired_sequence
    expected_mode = desired.get("mode") or ("full" if desired.get("enabled") is True else "blocked")
    applied = bool(current and activation.get("state") == "applied" and observed.get("state") == "applied"
                   and observed.get("fresh") is True and observed.get("mode") == expected_mode)
    state = "pending" if subscription.desired_enabled else "revoking"
    if current and activation.get("state") == "failed":
        state = "failed"
    elif applied:
        state = "blocked" if subscription.desired_enabled and desired.get("enabled") is not True else "applied"
    elif current and activation.get("state") == "applied" and subscription.desired_enabled and observed.get("fresh") is True and observed.get("mode") != expected_mode:
        state = "limited"
    subscription.observed_state = state
    subscription.observed_mode = observed.get("mode", "unknown")
    subscription.observed_sequence = desired.get("sequence") or 0
    subscription.observed_fresh = applied
    stamp = observed.get("observed_at")
    parsed = get_datetime(stamp) if stamp else None
    if parsed and parsed.tzinfo:
        parsed = parsed.astimezone(ZoneInfo("Asia/Manila")).replace(tzinfo=None)
    subscription.observed_at = parsed
    save_internal(subscription)


def status_job(subscription):
    if not frappe.db.get_single_value("ISP Settings", "enabled"): return
    try:
        from .billing import lock
        sub = lock(subscription)
        refresh_status(sub)
    except BridgeError:
        frappe.db.rollback()
        # Keep the last observation timestamp; never invent a new fresh sample.
        frappe.db.set_value("ISP Subscription", subscription, "observed_fresh", 0)
