import frappe

OWNER = {"System Manager", "ISP Owner"}
FINANCE = OWNER | {"ISP Finance"}
OPERATE = OWNER | {"ISP Operator"}
READ = FINANCE | OPERATE | {"ISP Viewer"}
SCOPED = ("ISP Gateway", "ISP Subscription", "ISP Billing Period", "ISP Outbox")


def roles(user=None):
    return set(frappe.get_roles(user or frappe.session.user))


def app_visible():
    return frappe.session.user != "Guest" and bool(roles() & READ)


def branches(user=None):
    user = user or frappe.session.user
    if user == "Guest" or not roles(user) & READ:
        return []
    if roles(user) & OWNER:
        return frappe.get_all("ISP Branch", pluck="name")
    return frappe.get_all("ISP Branch Access", filters={"user": user}, pluck="branch")


def require(branch=None, allowed=READ):
    if frappe.session.user == "Guest" or not roles() & allowed:
        frappe.throw("ISP permission required", frappe.PermissionError)
    if branch is not None and branch not in branches():
        frappe.throw("Branch access is not assigned", frappe.PermissionError)


def scoped_query(doctype, user=None, field="branch"):
    names = branches(user)
    values = ",".join(frappe.db.escape(name) for name in names) or "NULL"
    return f"`tab{doctype}`.`{field}` IN ({values})"


def gateway_query(user=None): return scoped_query("ISP Gateway", user)
def subscription_query(user=None): return scoped_query("ISP Subscription", user)
def period_query(user=None): return scoped_query("ISP Billing Period", user)
def outbox_query(user=None): return scoped_query("ISP Outbox", user)
def branch_query(user=None): return scoped_query("ISP Branch", user, "name")


def document_permission(doc, user=None, permission_type=None, ptype=None):
    permission_type = ptype or permission_type or "read"
    user = user or frappe.session.user
    branch = doc.name if doc.doctype == "ISP Branch" else doc.get("branch")
    if not roles(user) & READ or branch not in branches(user):
        return False
    if permission_type in ("write", "create", "delete", "submit", "cancel", "amend"):
        return False if doc.doctype in ("ISP Billing Period", "ISP Outbox") else bool(roles(user) & OWNER)
    return True  # Controller permits; native DocPerm/User Permissions still apply.


def native_grant(doctype, user=None, permission_type="read", doc=None):
    """Inspect effective native DocPerm without our hooks or ISP role grants.

    Returning a candidate is not an authorization override: Frappe still checks
    native User Permissions/company constraints. Owner-only grants stay scoped.
    """
    user = user or frappe.session.user
    user_roles = roles(user)
    if user == "Guest": return False
    if user == "Administrator" or user_roles & OWNER: return True
    candidates = [p for p in frappe.get_meta(doctype).permissions
                  if p.role in user_roles and not p.role.startswith("ISP ")
                  and not int(p.permlevel or 0) and p.get(permission_type)]
    if any(not p.get("if_owner") for p in candidates): return True
    return bool(candidates and doc is not None and doc.owner == user)


def native_query(doctype, user=None):
    user = user or frappe.session.user
    scoped = scoped_query(doctype, user, 'custom_isp_branch')
    blank = f"COALESCE(`tab{doctype}`.`custom_isp_branch`, '')=''"
    if native_grant(doctype, user): return f"({blank} OR {scoped})"
    # A genuine native owner-only grant must not become global through ISP read.
    probe = frappe._dict(owner=user)
    if native_grant(doctype, user, doc=probe):
        return f"(({blank} AND `tab{doctype}`.`owner`={frappe.db.escape(user)}) OR {scoped})"
    return scoped


def customer_query(user=None): return native_query("Customer", user)
def invoice_query(user=None): return native_query("Sales Invoice", user)
def payment_query(user=None): return native_query("Payment Entry", user)


def native_permission(doc, user=None, permission_type=None, ptype=None):
    user = user or frappe.session.user
    permission_type = ptype or permission_type or "read"
    branch = doc.get("custom_isp_branch")
    if not branch and permission_type == "create":
        customer = doc.get("customer") if doc.doctype == "Sales Invoice" else doc.get("party") if doc.doctype == "Payment Entry" and doc.get("party_type") == "Customer" else None
        if customer: branch = frappe.db.get_value("Customer", customer, "custom_isp_branch")
    if not branch:
        return bool(native_grant(doc.doctype, user, permission_type, doc))
    if not roles(user) & READ or branch not in branches(user):
        return False
    if permission_type in ("create", "write", "submit", "cancel", "delete", "amend") and not roles(user) & FINANCE:
        return False
    return True  # Frappe still enforces native role and user permissions.


def issue_query(user=None): return native_query("Issue", user)
