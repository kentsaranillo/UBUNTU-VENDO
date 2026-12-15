"""Branch-scoped network inventory, cached monitoring and an audited NBI outbox.

Reads never contact equipment. Transport is opt-in per adapter; uncertain writes
are never automatically re-posted. OLT inventory is cached/operator recorded,
not a claim of a universal vendor SNMP or provisioning implementation.
"""
import hashlib
import hmac
import json
import math
import re
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

import frappe
from frappe.utils import get_datetime, now_datetime
from frappe.utils.password import encrypt, decrypt, get_encryption_key

from . import permissions as access
from .logic import canonical, uuid_value
from .models import save_internal
from . import network_transport as transport

TYPES = ("ISP Network Adapter", "ISP Network Profile", "ISP OLT", "ISP ONU", "ISP Network Action")
CONFIG = {
    "ISP Network Adapter": ("adapter_name", "kind", "enabled", "endpoint_url", "allowed_cidr", "username", "password"),
    "ISP Network Profile": ("profile_name", "kind", "manufacturer", "model", "oui", "product_class", "hardware_version", "software_version",
                            "qualified", "qualification_note", "allow_refresh", "allow_reboot", "allow_wifi", "rx_path", "tx_path",
                            "los_path", "los_true_value", "ssid_path", "wifi_password_path", "rx_scale", "tx_scale",
                            "rx_warning_dbm", "rx_critical_dbm", "stale_seconds"),
    "ISP OLT": ("olt_name", "profile", "management_address", "serial", "enabled"),
    "ISP ONU": ("onu_name", "adapter", "profile", "olt", "pon_port", "subscription", "serial", "acs_device_id", "enabled"),
}
OBSERVED = ("status", "observed_at", "sampled_at", "last_error", "last_inform_at", "last_boot_at", "identity_json",
            "identity_match", "identity_context", "identity_observed_at", "rx_dbm", "tx_dbm", "rx_valid", "tx_valid", "los", "ssid", "ssid_observed_at", "sample_actor", "sample_reason")
TERMINAL = ("Observed", "Acknowledged", "Failed", "Cancelled")
ACTION_FIELDS = ("name", "onu", "branch", "operation", "state", "creation", "modified", "submitted_at", "finished_at",
                 "last_error", "reason", "actor", "task_id", "acknowledgement", "configuration_revision")
MANILA = ZoneInfo("Asia/Manila")


def _error(message):
    frappe.throw(message)


def _text(value, maximum=120, required=False):
    if not isinstance(value, str) or len(value.strip()) > maximum or re.search(r"[\x00-\x1f\x7f]", value):
        _error("Enter bounded text without control characters")
    value = value.strip()
    if required and not value:
        _error("Complete the required network fields")
    return value


def _stamp(value):
    if not value:
        return None
    try:
        parsed = value if isinstance(value, datetime) else datetime.fromisoformat(str(value).replace("Z", "+00:00"))
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=timezone.utc)
        parsed = parsed.astimezone(MANILA).replace(tzinfo=None)
        return parsed if parsed <= now_datetime() + timedelta(seconds=5) else None
    except (TypeError, ValueError, OverflowError):
        return None


def _iso(value):
    return get_datetime(value).replace(tzinfo=MANILA).astimezone(timezone.utc).isoformat().replace("+00:00", "Z") if value else None


def before_insert(doc):
    doc.configuration_revision = 1


def validate_record(doc):
    internal = bool(doc.flags.get("isp_internal"))
    old = doc.get_doc_before_save()
    if not internal:
        access.require(doc.branch, access.OWNER)
        if doc.doctype == "ISP Network Action":
            frappe.throw("Use the reviewed network action", frappe.PermissionError)
        if old and (doc.branch != old.branch or doc.configuration_revision != old.configuration_revision):
            _error("Network ownership or revision changed; reload the record")
        for key in OBSERVED:
            if doc.meta.has_field(key):
                doc.set(key, old.get(key) if old else None)
    if not doc.branch or not frappe.db.exists("ISP Branch", doc.branch):
        _error("Choose an ISP branch")
    if old and doc.branch != old.branch:
        _error("Create a new network record instead of moving its branch")
    if doc.doctype == "ISP Network Adapter":
        doc.adapter_name = _text(doc.adapter_name, required=True)
        if doc.kind not in ("GenieACS", "Cached OLT"):
            _error("Choose a supported network adapter")
        if doc.kind == "GenieACS":
            if doc.endpoint_url or doc.enabled:
                try: transport.endpoint(doc.endpoint_url, doc.allowed_cidr)
                except transport.NetworkError: _error("Use HTTPS on a private literal IP inside the reviewed private CIDR")
            if doc.enabled and (not doc.username or not (doc.password or doc.get_password("password", raise_exception=False))):
                _error("An authenticated HTTPS reverse proxy is required before enabling GenieACS")
            if doc.username: _text(doc.username, 120, True)
        elif doc.endpoint_url or doc.username or (doc.password and doc.password != "*****"):
            _error("Cached OLT adapters do not use remote credentials")
    elif doc.doctype == "ISP Network Profile":
        for key in ("profile_name", "manufacturer", "model", "product_class", "hardware_version", "software_version"):
            doc.set(key, _text(doc.get(key) or "", required=key in ("profile_name", "manufacturer", "model")))
        doc.oui = (doc.oui or "").upper()
        doc.qualification_note = _text(doc.qualification_note or "", 2000)
        if doc.kind not in ("GenieACS", "Cached OLT") or (doc.kind == "GenieACS" and not re.fullmatch(r"[0-9A-F]{6}", doc.oui)):
            _error("Choose the adapter kind and an exact six-digit OUI for GenieACS")
        for key in ("rx_path", "tx_path", "los_path", "ssid_path", "wifi_password_path"):
            try: transport.parameter_path(doc.get(key))
            except transport.NetworkError: _error("Use explicit Device or InternetGatewayDevice parameter paths")
        try: transport.read_paths(doc)
        except transport.NetworkError: _error("Monitoring and refresh paths cannot read WiFi keys or other credentials")
        if doc.allow_wifi and not doc.ssid_path:
            _error("The WiFi capability requires an explicit SSID parameter path")
        if doc.qualified and len((doc.qualification_note or "").strip()) < 15:
            _error("Document the exact model, firmware and verified capabilities before qualification")
        if old and old.qualified and doc.qualified and doc.qualification_note == old.qualification_note:
            reviewed_fields = [key for key in CONFIG[doc.doctype] if key not in ("profile_name", "qualification_note", "qualified")]
            if any(doc.get(key) != old.get(key) for key in reviewed_fields):
                doc.qualified = 0
        try:
            values = [float(doc.get(key)) for key in ("rx_scale", "tx_scale", "rx_warning_dbm", "rx_critical_dbm")]
            if not all(math.isfinite(v) for v in values) or not 0 < values[0] <= 1000 or not 0 < values[1] <= 1000:
                raise ValueError()
            if not -100 <= values[3] < values[2] <= 0 or not 60 <= int(doc.stale_seconds) <= 86400:
                raise ValueError()
        except (TypeError, ValueError, OverflowError):
            _error("Review optical scaling, ordered thresholds and a 60–86400 second freshness interval")
        if doc.kind == "Cached OLT" and (doc.allow_refresh or doc.allow_reboot or doc.allow_wifi):
            _error("Cached OLT profiles cannot execute physical device commands")
    elif doc.doctype in ("ISP OLT", "ISP ONU"):
        title = "olt_name" if doc.doctype == "ISP OLT" else "onu_name"
        doc.set(title, _text(doc.get(title), required=True))
        profile = frappe.get_doc("ISP Network Profile", doc.profile)
        if profile.branch != doc.branch:
            _error("The profile must belong to this branch")
        if doc.doctype == "ISP ONU":
            adapter = frappe.get_doc("ISP Network Adapter", doc.adapter)
            if adapter.branch != doc.branch or adapter.kind != "GenieACS" or profile.kind != "GenieACS":
                _error("Choose a GenieACS adapter and profile from this branch")
            doc.serial = _text(doc.serial, required=True)
            doc.acs_device_id = _text(doc.acs_device_id, 240, True)
            if any(char in doc.acs_device_id for char in ("/", "\\", "?", "#")):
                _error("Enter the exact ACS device identifier, not a URL")
            doc.binding_key = hashlib.sha256(canonical([doc.adapter, doc.acs_device_id]).encode()).hexdigest()
            for linked_type, key in (("ISP OLT", "olt"), ("ISP Subscription", "subscription")):
                if doc.get(key) and frappe.db.get_value(linked_type, doc.get(key), "branch") != doc.branch:
                    _error("All ONU bindings must belong to this branch")
        elif profile.kind != "Cached OLT":
            _error("OLT inventory uses an explicit cached monitoring profile")
    if doc.doctype in CONFIG:
        revision = int(old.configuration_revision or 1) if old else 1
        changed = bool(old and any(doc.get(key) != old.get(key) for key in CONFIG[doc.doctype]))
        doc.configuration_revision = revision + int(changed)


def _query(doctype, user=None):
    return access.scoped_query(doctype, user)


def adapter_query(user=None): return _query("ISP Network Adapter", user)
def profile_query(user=None): return _query("ISP Network Profile", user)
def olt_query(user=None): return _query("ISP OLT", user)
def onu_query(user=None): return _query("ISP ONU", user)
def action_query(user=None): return _query("ISP Network Action", user)


def document_permission(doc, user=None, permission_type=None, ptype=None):
    user, right = user or frappe.session.user, ptype or permission_type or "read"
    if not access.roles(user) & access.READ or doc.branch not in access.branches(user):
        return False
    if right in ("write", "create", "delete", "submit", "cancel", "amend"):
        return doc.doctype != "ISP Network Action" and right != "delete" and bool(access.roles(user) & access.OWNER)
    return True


def _action(row):
    value = {key: row.get(key) for key in ACTION_FIELDS}
    value["created_at"] = _iso(row.creation)
    for key in ("submitted_at", "finished_at"):
        value[key] = _iso(value[key])
    return value


def _identity_context(onu, adapter, profile):
    return hashlib.sha256(canonical({"onu": onu.name, "branch": onu.branch,
        "onu_revision": onu.configuration_revision, "device_id": onu.acs_device_id, "serial": onu.serial,
        "adapter": adapter.name, "adapter_revision": adapter.configuration_revision,
        "profile": profile.name, "profile_revision": profile.configuration_revision}).encode()).hexdigest()


def _identity_matches_current(onu, adapter, profile):
    if not onu.identity_match or onu.get("identity_context") != _identity_context(onu, adapter, profile):
        return False
    try:
        return transport.identity_matches(json.loads(onu.identity_json), profile, onu.serial)
    except (AttributeError, TypeError, ValueError):
        return False


def _identity_ready(onu, adapter, profile):
    stamps = (onu.last_inform_at, onu.get("identity_observed_at"))
    return bool(_identity_matches_current(onu, adapter, profile) and all(stamps)
                and all(-5 <= (now_datetime() - get_datetime(stamp)).total_seconds() <= profile.stale_seconds for stamp in stamps))


def _identity_source_at(device):
    stamps = []
    for suffix in ("HardwareVersion", "SoftwareVersion"):
        for root in ("Device.DeviceInfo.", "InternetGatewayDevice.DeviceInfo."):
            value, stamp = transport.read_path(device, root + suffix)
            if value is not None:
                stamp = _stamp(stamp)
                if not stamp: return None
                stamps.append(stamp)
                break
        else:
            return None
    return min(stamps)


def _configuration_doc(doctype, name):
    if doctype not in ("ISP Network Adapter", "ISP Network Profile"):
        raise ValueError("Unsupported network configuration lock")
    values = frappe.db.sql(f"SELECT configuration_revision FROM `tab{doctype}` WHERE name=%s FOR UPDATE", name)
    if not values:
        _error("Network configuration was not found")
    row = frappe.get_doc(doctype, name)
    if row.configuration_revision != values[0][0]:
        _error("Network configuration changed; reload before applying")
    return row


def _onu(row):
    profile = frappe.get_doc("ISP Network Profile", row.profile)
    adapter = frappe.get_doc("ISP Network Adapter", row.adapter)
    matched = _identity_matches_current(row, adapter, profile)
    fields = ("name", "onu_name", "branch", "adapter", "profile", "olt", "pon_port", "subscription", "serial", "configuration_revision",
              "rx_dbm", "tx_dbm", "los", "observed_at", "sampled_at", "last_inform_at", "identity_match", "last_error")
    result = {key: row.get(key) for key in fields}
    result["identity_match"] = matched
    result["rx_dbm"] = row.rx_dbm if row.rx_valid else None
    result["tx_dbm"] = row.tx_dbm if row.tx_valid else None
    stamp = get_datetime(row.observed_at) if row.observed_at else None
    fresh = bool(stamp and -5 <= (now_datetime() - stamp).total_seconds() <= profile.stale_seconds)
    context_matches = row.get("identity_context") == _identity_context(row, adapter, profile)
    result["status"] = ("Paused" if not row.enabled or not adapter.enabled else "Unknown" if not context_matches else "Identity mismatch" if row.sampled_at and not matched
                        else "Unknown" if not stamp else "Stale" if not fresh else "LOS" if row.los
                        else "Critical" if row.rx_valid and row.rx_dbm <= profile.rx_critical_dbm
                        else "Warning" if row.rx_valid and row.rx_dbm <= profile.rx_warning_dbm
                        else "Good" if row.rx_valid else "Unknown")
    enabled = bool(row.enabled and adapter.enabled and profile.qualified and access.roles() & access.OPERATE)
    ready = bool(enabled and _identity_ready(row, adapter, profile))
    result["capabilities"] = {key: bool((enabled if key == "refresh" else ready) and profile.get("allow_" + key)) for key in ("refresh", "reboot", "wifi")}
    for key in ("observed_at", "sampled_at", "last_inform_at"):
        result[key] = _iso(result[key])
    return result


@frappe.whitelist()
def network_dashboard(branch, offset=0, limit=50):
    access.require(branch)
    offset, limit = max(0, int(offset)), min(50, max(1, int(limit)))
    rows = frappe.get_all("ISP ONU", filters={"branch": branch}, fields=["name"], order_by="creation desc", start=offset, page_length=limit + 1)
    adapters = frappe.get_all("ISP Network Adapter", filters={"branch": branch}, fields=["name", "adapter_name", "kind", "enabled", "configuration_revision", "endpoint_url"], limit_page_length=100)
    profiles = frappe.get_all("ISP Network Profile", filters={"branch": branch}, fields=["name", "profile_name", "qualified", "manufacturer", "model", "allow_refresh", "allow_reboot", "allow_wifi", "configuration_revision"], limit_page_length=100)
    olts = frappe.get_all("ISP OLT", filters={"branch": branch}, fields=["name", "olt_name", "branch", "profile", "status", "observed_at", "sampled_at", "last_error", "configuration_revision"], limit_page_length=100)
    for row in olts:
        row.observed_at, row.sampled_at = _iso(row.observed_at), _iso(row.sampled_at)
    actions = frappe.get_all("ISP Network Action", filters={"branch": branch}, fields=list(ACTION_FIELDS), order_by="creation desc", limit_page_length=50)
    return {"branch": branch, "adapters": adapters, "profiles": profiles, "olts": olts,
            "onus": [_onu(frappe.get_doc("ISP ONU", row.name)) for row in rows[:limit]], "actions": [_action(row) for row in actions],
            "permissions": {"manage": bool(access.roles() & access.OWNER), "operate": bool(access.roles() & access.OPERATE)},
            "page": {"offset": offset, "limit": limit, "has_more": len(rows) > limit}, "sampled_at": _iso(now_datetime())}


@frappe.whitelist()
def onu_details(onu):
    row = frappe.get_doc("ISP ONU", onu)
    access.require(row.branch)
    actions = frappe.get_all("ISP Network Action", filters={"onu": row.name, "branch": row.branch}, fields=list(ACTION_FIELDS), order_by="creation desc", limit_page_length=20)
    return {"onu": _onu(row), "actions": [_action(action) for action in actions],
            "permissions": {"manage": bool(access.roles() & access.OWNER), "operate": bool(access.roles() & access.OPERATE)}, "sampled_at": _iso(now_datetime())}


def _connection(adapter):
    password = adapter.get_password("password", raise_exception=False)
    if not password or not adapter.username or len(password.encode()) > 1024:
        raise transport.NetworkError("NETWORK_CREDENTIALS_REQUIRED")
    transport.endpoint(adapter.endpoint_url, adapter.allowed_cidr)
    return {"endpoint_url": adapter.endpoint_url, "allowed_cidr": adapter.allowed_cidr, "username": adapter.username, "password": password}


def _fingerprint(value):
    return hmac.new(get_encryption_key().encode(), canonical(value).encode(), hashlib.sha256).hexdigest()


@frappe.whitelist(methods=["POST"])
def queue_action(onu, operation, request_id, expected_revision, reason, confirmed=0, ssid=None, wifi_password=None):
    row = frappe.get_doc("ISP ONU", onu)
    access.require(row.branch, access.OPERATE)
    try: request_id = uuid_value(request_id)
    except (TypeError, ValueError): _error("Use a stable request UUID")
    reason = _text(reason, 500, True)
    if len(reason) < 8 or str(confirmed) not in ("1", "True", "true"):
        _error("Confirm the device action and record a reason of at least eight characters")
    if operation not in ("refresh", "reboot", "wifi"):
        _error("Choose refresh, reboot or WiFi")
    args = {"onu": onu, "operation": operation, "request_id": request_id, "expected_revision": int(expected_revision),
            "reason": reason, "ssid": ssid, "wifi_password": wifi_password, "actor": frappe.session.user}
    fingerprint = _fingerprint(args)
    frappe.db.sql("SELECT name FROM `tabISP ONU` WHERE name=%s FOR UPDATE", row.name)
    existing = frappe.db.get_value("ISP Network Action", {"request_id": request_id}, ["name", "branch", "fingerprint"], as_dict=True)
    if existing:
        if existing.branch != row.branch or existing.fingerprint != fingerprint:
            _error("This request was already used with different device action details")
        return {"action": _action(frappe.get_doc("ISP Network Action", existing.name)), "replayed": True}
    row.reload()
    if int(row.configuration_revision) != int(expected_revision):
        _error("ONU configuration changed; reload before reviewing this action")
    adapter = _configuration_doc("ISP Network Adapter", row.adapter)
    profile = _configuration_doc("ISP Network Profile", row.profile)
    if not _onu(row)["capabilities"].get(operation):
        _error("This exact model capability is not qualified, identity matched and enabled")
    if frappe.db.exists("ISP Network Action", {"onu": row.name, "state": ["in", ["Queued", "Submitting", "Pending", "Uncertain"]]}):
        _error("Resolve the existing device action before issuing another command")
    if operation == "wifi":
        ssid = _text(ssid, 32, True)
        if len(ssid.encode()) > 32:
            _error("SSID must fit 32 UTF-8 bytes")
        if wifi_password:
            if not isinstance(wifi_password, str) or not (re.fullmatch(r"[\x20-\x7e]{8,63}", wifi_password) or re.fullmatch(r"[0-9A-Fa-f]{64}", wifi_password)):
                _error("Use an 8–63 character WiFi key or a 64-digit hexadecimal key")
            if wifi_password in reason:
                _error("Do not include the WiFi key in the audit reason")
    elif ssid is not None or wifi_password is not None:
        _error("WiFi values apply only to the WiFi action")
    payload = {"connection": _connection(adapter), "task": transport.task_for(operation, profile, ssid, wifi_password),
               "profile": {key: profile.get(key) for key in CONFIG["ISP Network Profile"]}, "device_id": row.acs_device_id,
               "serial": row.serial, "ssid": ssid, "has_secret": bool(wifi_password)}
    action = frappe.new_doc("ISP Network Action")
    action.update({"branch": row.branch, "onu": row.name, "adapter": adapter.name, "profile": profile.name, "operation": operation,
                   "request_id": request_id, "fingerprint": fingerprint, "actor": frappe.session.user, "reason": reason, "state": "Queued",
                   "onu_revision": row.configuration_revision, "adapter_revision": adapter.configuration_revision,
                   "profile_revision": profile.configuration_revision, "payload_cipher": encrypt(canonical(payload))})
    save_internal(action)
    frappe.enqueue("kingslink_isp.network_management.dispatch", queue="long", enqueue_after_commit=True)
    return {"action": _action(action), "replayed": False}


@frappe.whitelist(methods=["POST"])
def cancel_action(action, expected_modified, reason):
    row = frappe.get_doc("ISP Network Action", action)
    access.require(row.branch, access.OPERATE)
    frappe.db.sql("SELECT name FROM `tabISP ONU` WHERE name=%s FOR UPDATE", row.onu)
    row.reload()
    if str(row.modified) != str(get_datetime(expected_modified)) or row.state != "Queued" or row.submitted_at:
        _error("Only an unchanged, unsubmitted action can be cancelled")
    row.state, row.last_error, row.finished_at = "Cancelled", "Cancelled before submission: " + _text(reason, 300, True), now_datetime()
    save_internal(row)
    return {"action": _action(row)}


@frappe.whitelist(methods=["POST"])
def record_olt_sample(olt, expected_revision, observed_at, status, reason):
    row = frappe.get_doc("ISP OLT", olt)
    access.require(row.branch, access.OPERATE)
    frappe.db.sql("SELECT name FROM `tabISP OLT` WHERE name=%s FOR UPDATE", row.name)
    row.reload()
    stamp = _stamp(observed_at)
    if int(expected_revision) != row.configuration_revision or not stamp or status not in ("Up", "Down", "Unknown"):
        _error("Reload the OLT and enter a valid observation timestamp and status")
    if row.observed_at and stamp < get_datetime(row.observed_at):
        _error("An older observation cannot replace newer OLT evidence")
    row.status, row.observed_at, row.sampled_at = status, stamp, now_datetime()
    row.sample_actor, row.sample_reason = frappe.session.user, _text(reason, 500, True)
    save_internal(row)
    return {"olt": row.name, "status": row.status, "source": "Operator recorded", "observed_at": _iso(stamp)}


def _current(action, for_submission=False):
    onu = frappe.get_doc("ISP ONU", action.onu)
    adapter = _configuration_doc("ISP Network Adapter", action.adapter) if for_submission else frappe.get_doc("ISP Network Adapter", action.adapter)
    profile = _configuration_doc("ISP Network Profile", action.profile) if for_submission else frappe.get_doc("ISP Network Profile", action.profile)
    valid = (onu.branch == adapter.branch == profile.branch == action.branch and onu.enabled and adapter.enabled and profile.qualified
             and onu.adapter == adapter.name and onu.profile == profile.name and onu.configuration_revision == action.onu_revision
             and adapter.configuration_revision == action.adapter_revision and profile.configuration_revision == action.profile_revision
             and (action.operation == "refresh" or _identity_ready(onu, adapter, profile)))
    return onu, adapter, profile, valid


def dispatch():
    for name in frappe.get_all("ISP Network Action", filters={"state": "Queued"}, pluck="name", order_by="creation asc", limit_page_length=10):
        action = frappe.get_doc("ISP Network Action", name)
        try:
            frappe.db.sql("SELECT name FROM `tabISP ONU` WHERE name=%s FOR UPDATE", action.onu)
            action.reload()
            if action.state != "Queued":
                frappe.db.commit()
                continue
            _, _, _, valid = _current(action, for_submission=True)
            if not valid:
                action.state, action.last_error, action.finished_at = "Cancelled", "Configuration or identity evidence changed before submission", now_datetime()
                save_internal(action)
                frappe.db.commit()
                continue
            # Durable submission marker BEFORE outbound I/O; never re-POST a crash/timeout.
            action.state, action.submitted_at = "Submitting", now_datetime()
            save_internal(action)
            frappe.db.commit()
            payload = json.loads(decrypt(action.payload_cipher))
            status, result = transport.request(payload["connection"], "POST", transport.task_path(payload["device_id"]), payload["task"])
            task_id = result.get("_id") if isinstance(result, dict) else None
            if not isinstance(task_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,100}", task_id):
                raise transport.NetworkError("NETWORK_TASK_ID_UNCONFIRMED")
            action.reload()
            action.task_id, action.state = task_id, "Acknowledged" if status == 200 else "Pending"
            action.acknowledgement = "ACS reports execution; independent readback is separate" if status == 200 else "Queued at ACS; awaiting device inform"
            if status == 200: action.finished_at = now_datetime()
            save_internal(action)
            frappe.db.commit()
        except Exception as error:
            frappe.db.rollback()
            action.reload()
            action.state = "Uncertain" if action.submitted_at else "Failed"
            action.last_error = str(error) if isinstance(error, transport.NetworkError) else "NETWORK_OPERATION_UNCONFIRMED"
            save_internal(action)
            frappe.db.commit()


def sample_onu(onu):
    """Worker-only bounded read. A caller must never supply transport/configuration."""
    row = frappe.get_doc("ISP ONU", onu)
    adapter, profile = frappe.get_doc("ISP Network Adapter", row.adapter), frappe.get_doc("ISP Network Profile", row.profile)
    if not row.enabled or not adapter.enabled:
        return
    try:
        _, values = transport.request(_connection(adapter), "GET", transport.device_path(row.acs_device_id, profile))
        if not isinstance(values, list) or len(values) != 1 or not isinstance(values[0], dict) or values[0].get("_id") != row.acs_device_id:
            raise transport.NetworkError("NETWORK_BOUND_DEVICE_NOT_FOUND")
        value = values[0]
        frappe.db.sql("SELECT name FROM `tabISP ONU` WHERE name=%s FOR UPDATE", row.name)
        latest = frappe.get_doc("ISP ONU", row.name)
        if (latest.configuration_revision != row.configuration_revision
                or frappe.db.get_value("ISP Network Adapter", adapter.name, "configuration_revision") != adapter.configuration_revision
                or frappe.db.get_value("ISP Network Profile", profile.name, "configuration_revision") != profile.configuration_revision):
            return
        row = latest
        row.identity_json = canonical(transport.identity(value))
        row.identity_match = transport.identity_matches(json.loads(row.identity_json), profile, row.serial)
        row.identity_context = _identity_context(row, adapter, profile)
        row.identity_observed_at = _identity_source_at(value)
        row.last_inform_at, row.last_boot_at = _stamp(value.get("_lastInform")), _stamp(value.get("_lastBoot"))
        stamps = []
        for path_key, field, scale in (("rx_path", "rx_dbm", profile.rx_scale), ("tx_path", "tx_dbm", profile.tx_scale)):
            val, stamp = transport.read_path(value, profile.get(path_key) or "")
            row.set(field, transport.number(val, scale))
            row.set("rx_valid" if field == "rx_dbm" else "tx_valid", int(row.get(field) is not None and bool(_stamp(stamp))))
            if _stamp(stamp): stamps.append(_stamp(stamp))
        val, stamp = transport.read_path(value, profile.los_path or "")
        row.los = int(str(val).lower() == str(profile.los_true_value or "true").lower()) if val is not None else 0
        if _stamp(stamp): stamps.append(_stamp(stamp))
        row.ssid, stamp = transport.read_path(value, profile.ssid_path or "")
        row.ssid = str(row.ssid)[:32] if row.ssid is not None else None
        row.ssid_observed_at, row.observed_at = _stamp(stamp), min(stamps) if stamps else None
        row.sampled_at, row.last_error = now_datetime(), "" if row.identity_match else "NETWORK_DEVICE_IDENTITY_MISMATCH"
        row.status = _onu(row)["status"]
        save_internal(row)
        _observe_actions(row)
    except transport.NetworkError as error:
        row.sampled_at, row.last_error = now_datetime(), str(error)
        save_internal(row)


def _observe_actions(onu):
    for name in frappe.get_all("ISP Network Action", filters={"onu": onu.name, "state": ["in", ["Pending", "Uncertain", "Acknowledged"]]}, pluck="name", limit_page_length=10):
        action = frappe.get_doc("ISP Network Action", name)
        if not action.submitted_at or not onu.identity_match:
            continue
        _, _, _, valid = _current(action)
        if not valid: continue
        payload = json.loads(decrypt(action.payload_cipher))
        after = get_datetime(action.submitted_at)
        observed = ((action.operation == "reboot" and onu.last_boot_at and get_datetime(onu.last_boot_at) > after)
                    or (action.operation == "refresh" and onu.observed_at and get_datetime(onu.observed_at) > after)
                    or (action.operation == "wifi" and not payload["has_secret"] and onu.ssid == payload["ssid"]
                        and onu.ssid_observed_at and get_datetime(onu.ssid_observed_at) > after))
        if observed:
            action.state, action.finished_at, action.last_error = "Observed", now_datetime(), ""
            save_internal(action)
        elif action.state == "Pending" and action.task_id:
            _, pending = transport.request(payload["connection"], "GET", transport.pending_path(action.task_id, payload["device_id"]))
            if not isinstance(pending, list): raise transport.NetworkError("NETWORK_TASK_READBACK_INVALID")
            if not pending:
                action.state, action.last_error = "Uncertain", "Task no longer listed; execution is not independently verified"
                save_internal(action)


def tick():
    """Bounded scheduler work; never executes more than one transport batch per tick."""
    # A lost worker must not leave a submission marker looking merely queued.
    for row in frappe.get_all("ISP Network Action", filters={"state": "Submitting", "submitted_at": ["<", now_datetime() - timedelta(seconds=30)]}, fields=["name"], limit_page_length=20):
        action = frappe.get_doc("ISP Network Action", row.name)
        action.state, action.last_error = "Uncertain", "Worker ended before the submission outcome was recorded"
        save_internal(action)
    frappe.db.commit()
    dispatch()
    names = frappe.db.sql("""SELECT o.name FROM `tabISP ONU` o JOIN `tabISP Network Adapter` a ON a.name=o.adapter
                           WHERE o.enabled=1 AND a.enabled=1 AND o.branch=a.branch
                           ORDER BY COALESCE(o.sampled_at,'1970-01-01'),o.creation LIMIT 20""", as_dict=True)
    for row in names:
        try:
            sample_onu(row.name)
            frappe.db.commit()
        except Exception:
            frappe.db.rollback()  # No upstream payloads/credentials in scheduler logs.
