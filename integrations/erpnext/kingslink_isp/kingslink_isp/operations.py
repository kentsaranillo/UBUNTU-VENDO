"""Branch-scoped ISP field operations; native ERPNext owns money and stock.

All mutations are POST-only, transaction-bound, row-locked and UUID-idempotent.
A fiber connection describes operator records, never a live optical measurement.
"""
import json
import math
import re
from contextlib import contextmanager
from decimal import Decimal, InvalidOperation
from uuid import uuid4
import frappe
from frappe.utils import get_datetime, now_datetime, escape_html
from . import permissions as access
from .logic import canonical, digest, uuid_value

WORK_FIELDS = ["name", "branch", "subscription", "customer", "kind", "subject", "status", "assignee", "scheduled_at", "issue", "revision", "modified", "completed_at", "installation_invoice"]
NODE_FIELDS = ["name", "branch", "kind", "label", "parent_node", "latitude", "longitude", "has_coordinates", "capacity", "enabled", "revision", "modified"]
CONNECTION_FIELDS = ["name", "branch", "subscription", "customer", "nap", "port", "state", "latitude", "longitude", "has_coordinates", "serial_no", "revision", "modified"]
OPERATIONS_TYPES = ("ISP Work Order", "ISP Fiber Node", "ISP Fiber Connection", "ISP Operation Request")


def query(doctype, user=None):
    if doctype == "ISP Operation Request" and not access.roles(user) & access.OWNER: return "1=0"
    return access.scoped_query(doctype, user)


def work_query(user=None): return query("ISP Work Order", user)
def node_query(user=None): return query("ISP Fiber Node", user)
def connection_query(user=None): return query("ISP Fiber Connection", user)
def request_query(user=None): return query("ISP Operation Request", user)


def document_permission(doc, user=None, ptype=None, permission_type=None):
    user = user or frappe.session.user
    action = ptype or permission_type or "read"
    if action not in ("read", "select", "print"): return False
    if doc.doctype == "ISP Operation Request" and not access.roles(user) & access.OWNER: return False
    return bool(access.roles(user) & access.READ and doc.branch in access.branches(user))


def validate_document(doc):
    # These operational writes always go through actions that bind branch,
    # revision and request UUID. Native forms remain useful read-only records.
    if doc.doctype == "ISP Work Material": return
    if not doc.flags.get("isp_operations"):
        frappe.throw("Use the scoped ISP operations action", frappe.PermissionError)
    if not doc.branch or not frappe.db.exists("ISP Branch", doc.branch): frappe.throw("ISP branch was not found")
    if doc.doctype != "ISP Operation Request":
        if doc.company != frappe.db.get_value("ISP Branch", doc.branch, "company"): frappe.throw("ISP company mismatch")
        if doc.get("subscription"):
            sub = frappe.db.get_value("ISP Subscription", doc.subscription, ["branch", "customer"], as_dict=True)
            if not sub or sub.branch != doc.branch or sub.customer != doc.customer: frappe.throw("Subscription ownership mismatch")


@contextmanager
def privilege(doc):
    previous = {key: doc.flags.get(key) for key in ("isp_operations", "ignore_permissions")}
    doc.flags.isp_operations = True
    try: yield
    finally:
        for key, value in previous.items():
            if value is None: doc.flags.pop(key, None)
            else: doc.flags[key] = value


def save(doc):
    with privilege(doc):
        return doc.insert(ignore_permissions=True) if doc.is_new() else doc.save(ignore_permissions=True)


def text(value, label, limit=2000, required=False, multiline=False):
    if value is None: value = ""
    if not isinstance(value, str): frappe.throw("Enter " + label + " as text")
    value = value.strip()
    pattern = r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]" if multiline else r"[\x00-\x1f\x7f]"
    if len(value) > limit or (required and not value) or re.search(pattern, value): frappe.throw("Enter valid " + label)
    return value


def integer(value, label, minimum=1, maximum=100000):
    if isinstance(value, bool) or not str(value).isdecimal(): frappe.throw("Enter a whole " + label)
    parsed = int(value)
    if not minimum <= parsed <= maximum: frappe.throw("Enter a valid " + label)
    return parsed


def coordinates(latitude, longitude):
    if latitude in (None, "") and longitude in (None, ""): return None, None
    try:
        lat, lon = float(latitude), float(longitude)
        if not math.isfinite(lat) or not math.isfinite(lon) or not -90 <= lat <= 90 or not -180 <= lon <= 180: raise ValueError()
        return lat, lon
    except (TypeError, ValueError): frappe.throw("Enter a valid latitude and longitude pair")


def lock(doctype, name):
    if doctype not in OPERATIONS_TYPES + ("ISP Subscription",): raise ValueError("Unsupported lock")
    if not frappe.db.sql(f"SELECT name FROM `tab{doctype}` WHERE name=%s FOR UPDATE", name): frappe.throw("ISP record was not found")
    return frappe.get_doc(doctype, name)


def revision(doc, expected):
    if integer(expected, "revision", maximum=2147483647) != doc.revision:
        frappe.throw("Record changed. Reload before applying this action", frappe.TimestampMismatchError)


def branch_for_subscription(name):
    branch = frappe.db.get_value("ISP Subscription", name, "branch")
    if not branch: frappe.throw("Subscriber was not found")
    return branch


def _run_locked(branch, request_id, operation, values, action, allowed=access.OPERATE):
    access.require(branch, allowed)
    try: request_id = uuid_value(request_id)
    except (ValueError, TypeError): frappe.throw("A request UUID is required")
    # One branch transaction serializes request insertion, topology capacity and
    # job assignment. A unique request ID is a second cross-branch fence.
    if not frappe.db.sql("SELECT name FROM `tabISP Branch` WHERE name=%s FOR UPDATE", branch): frappe.throw("Branch was not found")
    fingerprint = digest({"branch": branch, "actor": frappe.session.user, "operation": operation, "values": values})
    rows = frappe.db.sql("SELECT name FROM `tabISP Operation Request` WHERE request_id=%s FOR UPDATE", request_id)
    if rows:
        prior = frappe.get_doc("ISP Operation Request", rows[0][0])
        if prior.fingerprint != fingerprint: frappe.throw("Request conflicts with its original terms")
        result = json.loads(prior.result_json)
        return {**result, "replayed": True}
    result = json.loads(frappe.as_json(action()))
    record = frappe.get_doc({"doctype": "ISP Operation Request", "branch": branch, "request_id": request_id,
                            "operation": operation, "actor": frappe.session.user, "fingerprint": fingerprint,
                            "result_json": canonical(result)})
    save(record)
    return {**result, "replayed": False}


def run(branch, request_id, operation, values, action, allowed=access.OPERATE):
    access.require(branch, allowed)
    previous = frappe.db.sql("SELECT @@SESSION.innodb_lock_wait_timeout")[0][0]
    frappe.db.sql("SET SESSION innodb_lock_wait_timeout=3")
    try:
        return _run_locked(branch, request_id, operation, values, action, allowed)
    except Exception as exc:
        if getattr(exc, "args", ()) and exc.args[0] in (1205, 1213):
            frappe.throw("Another operation is applying. Reload before retrying this request", frappe.TimestampMismatchError)
        raise
    finally:
        frappe.db.sql("SET SESSION innodb_lock_wait_timeout=%s", int(previous))


def operator(assignee, branch):
    if not assignee: return None
    if not frappe.db.get_value("User", assignee, "enabled") or not access.roles(assignee) & access.OPERATE or branch not in access.branches(assignee):
        frappe.throw("Choose an enabled technician assigned to this branch")
    return assignee


def scheduled(value):
    if not value: return None
    try: return get_datetime(value)
    except (TypeError, ValueError): frappe.throw("Enter a valid scheduled date and time")


def check_issue(name, branch, subscription=None):
    if not name: return
    issue = frappe.db.get_value("Issue", name, ["custom_isp_branch", "custom_isp_subscription"], as_dict=True)
    if not issue or issue.custom_isp_branch != branch or (subscription and issue.custom_isp_subscription != subscription): frappe.throw("Issue belongs to another subscriber or branch")


@frappe.whitelist()
def dashboard(branch):
    access.require(branch)
    users = frappe.get_all("ISP Branch Access", filters={"branch": branch}, pluck="user")
    if access.roles() & access.OPERATE and frappe.session.user not in users:
        users.append(frappe.session.user)
    # Owners may be explicitly selected by username; the list is branch grants,
    # not a global employee/user directory.
    technicians = [{"name": user, "label": frappe.db.get_value("User", user, "full_name")} for user in users
                   if frappe.db.get_value("User", user, "enabled") and access.roles(user) & access.OPERATE]
    issues = frappe.get_all("Issue", filters={"custom_isp_branch": branch}, fields=["name", "subject", "status", "customer", "custom_isp_subscription", "modified"], limit_page_length=200, order_by="modified desc")
    return {"work_orders": frappe.get_all("ISP Work Order", filters={"branch": branch}, fields=WORK_FIELDS, limit_page_length=200, order_by="modified desc"),
            "fiber_nodes": frappe.get_all("ISP Fiber Node", filters={"branch": branch}, fields=NODE_FIELDS, limit_page_length=500, order_by="kind,label"),
            "connections": frappe.get_all("ISP Fiber Connection", filters={"branch": branch}, fields=CONNECTION_FIELDS, limit_page_length=500, order_by="modified desc"),
            "issues": issues, "technicians": technicians,
            "subscriptions": frappe.get_all("ISP Subscription", filters={"branch": branch}, fields=["name", "customer", "customer_name", "installation_status", "configuration_revision"], limit_page_length=500),
            "permissions": {"manage": bool(access.roles() & access.OWNER), "operate": bool(access.roles() & access.OPERATE)},
            "limits": {"work_orders": 200, "fiber_nodes": 500, "connections": 500, "issues": 200, "subscriptions": 500}}


@frappe.whitelist()
def work_order_detail(work_order):
    branch = frappe.db.get_value("ISP Work Order", work_order, "branch")
    access.require(branch)
    job = frappe.get_doc("ISP Work Order", work_order)
    return {"work_order": {key: job.get(key) for key in WORK_FIELDS + ["notes", "completion_evidence"]},
            "materials": [{key: row.get(key) for key in ("item", "quantity", "stock_entry", "serial_no", "asset")} for row in job.materials]}


@frappe.whitelist(methods=["POST"])
def create_work_order(request_id, subscription, kind, subject, assignee=None, scheduled_at=None, issue=None):
    branch = branch_for_subscription(subscription)
    values = locals().copy()
    def action():
        sub = lock("ISP Subscription", subscription)
        if sub.closed: frappe.throw("Closed subscriptions cannot receive new work")
        if kind not in ("Installation", "Repair"): frappe.throw("Choose Installation or Repair")
        if kind == "Installation":
            if sub.installation_status == "Complete": frappe.throw("Installation is already complete")
            if sub.installation_work_order and frappe.db.get_value("ISP Work Order", sub.installation_work_order, "status") != "Cancelled":
                frappe.throw("Use the subscriber's existing installation work order")
            if frappe.db.exists("ISP Work Order", {"subscription": subscription, "kind": kind, "status": ["in", ["Open", "Scheduled", "In Progress"]]}): frappe.throw("An installation work order is already open")
        check_issue(issue, branch, subscription)
        job = frappe.get_doc({"doctype": "ISP Work Order", "branch": branch, "company": sub.company, "subscription": subscription,
                              "customer": sub.customer, "kind": kind, "subject": text(subject, "subject", 160, True),
                              "assignee": operator(assignee, branch), "scheduled_at": scheduled(scheduled_at), "issue": issue,
                              "status": "Scheduled" if scheduled_at else "Open", "revision": 1})
        save(job)
        if kind == "Installation":
            from .models import save_internal
            sub.installation_work_order = job.name
            save_internal(sub)
        return {"work_order": job.name, "revision": job.revision}
    return run(branch, request_id, "work.create", values, action)


@frappe.whitelist(methods=["POST"])
def update_work_order(request_id, work_order, expected_revision, action, notes=None, assignee=None, scheduled_at=None, expected_configuration_revision=None):
    branch = frappe.db.get_value("ISP Work Order", work_order, "branch")
    if not branch: frappe.throw("Work order was not found")
    values = locals().copy()
    def change():
        job = lock("ISP Work Order", work_order)
        revision(job, expected_revision)
        if job.status in ("Completed", "Cancelled"): frappe.throw("Completed or cancelled work cannot be changed")
        evidence = text(notes, "work notes", 2000, True, True)
        installation = None
        if action == "schedule":
            if job.status == "In Progress": frappe.throw("Work has already started")
            job.assignee, job.scheduled_at = operator(assignee, branch), scheduled(scheduled_at)
            if not job.assignee or not job.scheduled_at: frappe.throw("Choose a technician and scheduled time")
            job.status = "Scheduled"
        elif action == "start":
            if job.status not in ("Open", "Scheduled"): frappe.throw("Work has already started")
            if not job.assignee: frappe.throw("Assign a technician before starting work")
            job.status = "In Progress"
        elif action == "complete":
            if job.status != "In Progress": frappe.throw("Start the work order before completion")
            if len(evidence) < 10: frappe.throw("Record completion evidence (10–2000 characters)")
            if job.kind == "Installation":
                from .api import complete_installation
                prior_context = frappe.flags.get("isp_work_completion")
                frappe.flags.isp_work_completion = job.name
                try:
                    installation = complete_installation(job.subscription, evidence=evidence, request_id=request_id,
                                                         expected_configuration_revision=expected_configuration_revision)
                finally:
                    if prior_context is None: frappe.flags.pop("isp_work_completion", None)
                    else: frappe.flags.isp_work_completion = prior_context
                job.installation_invoice = installation["invoice"]
            job.status, job.completed_at, job.completion_evidence = "Completed", now_datetime(), evidence
        elif action == "cancel": job.status = "Cancelled"
        else: frappe.throw("Choose a supported work action")
        job.notes, job.revision = evidence, job.revision + 1
        save(job)
        job.add_comment("Info", "Work action: " + escape_html(action) + " by " + escape_html(frappe.session.user))
        result = {"work_order": job.name, "revision": job.revision}
        if installation: result["installation"] = installation
        return result
    return run(branch, request_id, "work." + str(action), values, change)


@frappe.whitelist(methods=["POST"])
def save_fiber_node(request_id, branch, kind, label, parent=None, latitude=None, longitude=None, capacity=0, node=None, expected_revision=None, enabled=1):
    values = locals().copy()
    def action():
        if kind not in ("OLT", "PON", "FDT", "NAP"): frappe.throw("Choose a supported fiber node kind")
        lat, lon = coordinates(latitude, longitude)
        on = integer(enabled, "enabled state", minimum=0, maximum=1)
        cap = integer(capacity, "capacity", minimum=0, maximum=4096)
        if kind == "NAP" and not cap: frappe.throw("Set NAP port capacity")
        expected_parent = {"PON": "OLT", "FDT": "PON", "NAP": "FDT"}.get(kind)
        if expected_parent:
            row = lock("ISP Fiber Node", parent) if parent else None
            if not row or row.branch != branch or row.kind != expected_parent or not row.enabled: frappe.throw("Choose an enabled parent in this branch")
        elif parent: frappe.throw("OLT nodes do not have an ISP parent")
        if node:
            doc = lock("ISP Fiber Node", node)
            if doc.branch != branch: frappe.throw("Fiber node belongs to another branch")
            revision(doc, expected_revision)
            if doc.kind != kind or doc.parent_node != parent: frappe.throw("Create a new node instead of changing its topology ownership")
            if kind == "NAP" and frappe.db.exists("ISP Fiber Connection", {"nap": node, "state": ["in", ["Reserved", "Connected"]], "port": [">", cap]}): frappe.throw("Capacity cannot discard an occupied port")
            if not on and (frappe.db.exists("ISP Fiber Node", {"parent_node": node, "enabled": 1}) or frappe.db.exists("ISP Fiber Connection", {"nap": node, "state": ["in", ["Reserved", "Connected"]]})):
                frappe.throw("Release connected drops and disable child nodes before retiring this node")
            doc.revision += 1
        else:
            doc = frappe.get_doc({"doctype": "ISP Fiber Node", "branch": branch, "company": frappe.db.get_value("ISP Branch", branch, "company"), "kind": kind, "parent_node": parent, "enabled": 1, "revision": 1})
        doc.enabled = on
        doc.has_coordinates = int(lat is not None)
        doc.label, doc.latitude, doc.longitude, doc.capacity = text(label, "node label", 120, True), lat, lon, cap
        save(doc)
        return {"node": doc.name, "revision": doc.revision}
    return run(branch, request_id, "fiber.node", values, action, access.OWNER)


@frappe.whitelist(methods=["POST"])
def reserve_fiber(request_id, subscription, nap, port, latitude=None, longitude=None, serial_no=None):
    branch = branch_for_subscription(subscription)
    values = locals().copy()
    def action():
        sub = lock("ISP Subscription", subscription)
        node = lock("ISP Fiber Node", nap)
        if sub.closed or node.branch != branch or node.kind != "NAP" or not node.enabled: frappe.throw("Choose an enabled NAP in this subscriber branch")
        number = integer(port, "NAP port", maximum=node.capacity)
        if frappe.db.exists("ISP Fiber Connection", {"slot_key": nap + ":" + str(number)}): frappe.throw("NAP port is already reserved")
        if frappe.db.exists("ISP Fiber Connection", {"subscriber_key": subscription}): frappe.throw("Subscriber already has a reserved or connected drop")
        lat, lon = coordinates(latitude, longitude)
        if serial_no:
            serial = frappe.db.get_value("Serial No", serial_no, ["company", "customer"], as_dict=True)
            if not serial or serial.company != sub.company or serial.customer != sub.customer: frappe.throw("Choose a serial belonging to this company/customer")
        doc = frappe.get_doc({"doctype": "ISP Fiber Connection", "branch": branch, "company": sub.company, "subscription": subscription,
                              "customer": sub.customer, "nap": nap, "port": number, "state": "Reserved", "latitude": lat, "longitude": lon,
                              "serial_no": serial_no, "has_coordinates": int(lat is not None), "slot_key": nap + ":" + str(number), "subscriber_key": subscription, "revision": 1})
        save(doc)
        return {"connection": doc.name, "revision": doc.revision}
    return run(branch, request_id, "fiber.reserve", values, action)


@frappe.whitelist(methods=["POST"])
def transition_fiber(request_id, connection, expected_revision, state):
    branch = frappe.db.get_value("ISP Fiber Connection", connection, "branch")
    values = locals().copy()
    def action():
        doc = lock("ISP Fiber Connection", connection)
        revision(doc, expected_revision)
        if state not in ("Connected", "Released") or doc.state == "Released" or state == doc.state: frappe.throw("Choose a valid next drop state")
        if state == "Released": doc.slot_key = doc.subscriber_key = None
        doc.state, doc.revision = state, doc.revision + 1
        save(doc)
        return {"connection": doc.name, "revision": doc.revision}
    return run(branch, request_id, "fiber.transition", values, action)


@frappe.whitelist(methods=["POST"])
def link_work_material(request_id, work_order, expected_revision, item, quantity=1, stock_entry=None, serial_no=None, asset=None):
    branch = frappe.db.get_value("ISP Work Order", work_order, "branch")
    values = locals().copy()
    def action():
        job = lock("ISP Work Order", work_order)
        revision(job, expected_revision)
        if job.status in ("Completed", "Cancelled"): frappe.throw("Closed work cannot add material references")
        if not frappe.db.exists("Item", item): frappe.throw("Item was not found")
        try: qty = Decimal(str(quantity))
        except (InvalidOperation, ValueError): frappe.throw("Enter a positive quantity")
        if not qty.is_finite() or not 0 < qty <= 100000: frappe.throw("Enter a positive quantity")
        if not any((stock_entry, serial_no, asset)): frappe.throw("Choose a native stock entry, serial or asset")
        if stock_entry:
            entry = frappe.get_doc("Stock Entry", stock_entry)
            if entry.company != job.company or entry.docstatus != 1 or entry.get("custom_isp_branch") != branch: frappe.throw("Choose a submitted stock entry in this company")
            if not any(row.item_code == item and float(row.qty) >= qty for row in entry.items): frappe.throw("Stock entry does not include the recorded item quantity")
        if serial_no:
            serial = frappe.get_doc("Serial No", serial_no)
            if serial.company != job.company or serial.item_code != item or serial.customer not in (None, "", job.customer) or qty != 1: frappe.throw("Serial does not match this item/company/customer")
            in_branch_entry = False
            if stock_entry:
                for row in entry.items:
                    if row.item_code != item: continue
                    if serial_no in (row.get("serial_no") or "").splitlines(): in_branch_entry = True
                    bundle = row.get("serial_and_batch_bundle")
                    if bundle and frappe.db.exists("Serial and Batch Entry", {"parent": bundle, "serial_no": serial_no}): in_branch_entry = True
            if serial.customer != job.customer and not in_branch_entry:
                frappe.throw("Serial must belong to this customer or the selected branch stock entry")
        if asset:
            record = frappe.get_doc("Asset", asset)
            if record.company != job.company or record.get("custom_isp_branch") != branch or record.item_code != item or record.docstatus != 1 or qty != 1: frappe.throw("Choose a submitted matching asset in this company")
        if any((serial_no and row.serial_no == serial_no) or (asset and row.asset == asset) for row in job.materials): frappe.throw("This equipment is already linked to the job")
        job.append("materials", {"item": item, "quantity": float(qty), "stock_entry": stock_entry, "serial_no": serial_no, "asset": asset})
        job.revision += 1
        save(job)
        return {"work_order": job.name, "revision": job.revision}
    return run(branch, request_id, "work.material", values, action)


def validate_native_issue(doc, method=None):
    old = doc.get_doc_before_save()
    if old and any(old.get(key) != doc.get(key) for key in ("custom_isp_branch", "custom_isp_subscription")):
        frappe.throw("ISP issue ownership cannot change")
    branch = doc.get("custom_isp_branch")
    customer_branch = frappe.db.get_value("Customer", doc.customer, "custom_isp_branch") if doc.get("customer") else None
    subscription = doc.get("custom_isp_subscription")
    if subscription:
        sub = frappe.db.get_value("ISP Subscription", subscription, ["branch", "customer"], as_dict=True)
        if not sub or sub.customer != doc.customer: frappe.throw("Issue subscription mismatch")
        if branch and branch != sub.branch: frappe.throw("Issue branch mismatch")
        branch = sub.branch
    if customer_branch:
        if branch and branch != customer_branch: frappe.throw("Issue customer branch mismatch")
        branch = customer_branch
    if branch:
        doc.custom_isp_branch = branch
        if not doc.flags.get("isp_operations"): access.require(branch, access.OPERATE)
    elif not doc.flags.get("isp_operations") and not access.native_grant("Issue", permission_type="create" if doc.is_new() else "write", doc=doc):
        frappe.throw("Native support permission is required", frappe.PermissionError)


@frappe.whitelist(methods=["POST"])
def create_issue(request_id, subscription, subject, description):
    branch = branch_for_subscription(subscription)
    values = locals().copy()
    def action():
        sub = lock("ISP Subscription", subscription)
        issue = frappe.get_doc({"doctype": "Issue", "customer": sub.customer, "company": sub.company, "status": "Open",
                                "subject": text(subject, "subject", 160, True), "description": escape_html(text(description, "description", 8000, True, True)),
                                "custom_isp_branch": branch, "custom_isp_subscription": subscription})
        save(issue)
        return {"issue": issue.name, "modified": str(issue.modified)}
    return run(branch, request_id, "support.create", values, action)


@frappe.whitelist(methods=["POST"])
def update_issue(request_id, issue, expected_modified, action, message):
    branch = frappe.db.get_value("Issue", issue, "custom_isp_branch")
    if not branch: frappe.throw("ISP issue was not found")
    values = locals().copy()
    def change():
        frappe.db.sql("SELECT name FROM `tabIssue` WHERE name=%s FOR UPDATE", issue)
        doc = frappe.get_doc("Issue", issue)
        if str(doc.modified) != str(expected_modified): frappe.throw("Issue changed. Reload before updating", frappe.TimestampMismatchError)
        body = text(message, "support message", 8000, True, True)
        if action == "resolve": doc.status, doc.resolution_details = "Resolved", escape_html(body)
        elif action == "reopen": doc.status = "Open"
        elif action != "reply": frappe.throw("Choose a supported support action")
        save(doc)
        doc.add_comment("Comment", escape_html(body))
        return {"issue": doc.name, "modified": str(doc.modified)}
    return run(branch, request_id, "support." + str(action), values, change)


@frappe.whitelist(methods=["POST"])
def close_subscription(request_id, subscription, expected_configuration_revision, reason, confirmed):
    """Close a contract, never delete or refund its native financial evidence."""
    branch = branch_for_subscription(subscription)
    values = locals().copy()
    def action():
        from . import api, billing
        from .models import save_internal
        sub = lock("ISP Subscription", subscription)
        api.check_configuration(sub, expected_configuration_revision)
        consent = int(confirmed) if isinstance(confirmed, bool) else confirmed
        if str(consent) != "1": frappe.throw("Confirm service closure before applying it")
        explanation = text(reason, "closure reason", 500, True)
        if len(explanation) < 8: frappe.throw("Record a closure reason (8–500 characters)")
        if sub.closed:
            return {"subscription": sub.name, "status": api.public(sub), "cancelled_installations": []}
        # Operations share the branch mutex before subscription/job locks.
        # Billing/status workers hold a subscription only and never lock jobs.
        rows = frappe.db.sql("""SELECT name FROM `tabISP Work Order`
            WHERE subscription=%s AND branch=%s AND kind='Installation'
            AND status IN ('Open','Scheduled','In Progress') ORDER BY name FOR UPDATE""", (sub.name, branch))
        cancelled = []
        for row in rows:
            job = frappe.get_doc("ISP Work Order", row[0])
            job.status, job.revision = "Cancelled", job.revision + 1
            job.notes = ((job.notes or "") + "\nService closed: " + explanation).strip()
            save(job)
            job.add_comment("Info", "Installation cancelled by service closure. Actor: " + escape_html(frappe.session.user))
            cancelled.append(job.name)
        sub.closed = 1
        save_internal(sub)
        sub.add_comment("Info", "Service closed by " + escape_html(frappe.session.user) + ". Reason: " + escape_html(explanation) +
                        ". Financial records retained; no deletion or refund.")
        sub, _ = billing.reconcile(sub.name)
        return {"subscription": sub.name, "status": api.public(sub), "cancelled_installations": cancelled}
    return run(branch, request_id, "subscription.close", values, action, access.OWNER)
