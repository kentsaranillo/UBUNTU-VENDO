"""Branch tags and read models over native ERPNext/HRMS business documents.

No parallel stock, accounting or payroll engine. Native role grants, validation,
submission, ledgers and cancellation remain authoritative.
"""
import frappe
from frappe.utils import getdate, now_datetime
from . import permissions as access

BUSINESS_TYPES = (
    "Purchase Order", "Purchase Receipt", "Purchase Invoice", "Stock Entry", "Asset",
    "Employee", "Payroll Entry", "Salary Slip", "Expense Claim",
)
SOURCE_LINKS = {
    "Stock Entry": (("Stock Entry", "outgoing_stock_entry"), ("Stock Entry", "source_stock_entry")),
    "Salary Slip": (("Employee", "employee"), ("Payroll Entry", "payroll_entry")),
    "Expense Claim": (("Employee", "employee"),),
    "Asset": (("Purchase Invoice", "purchase_invoice"), ("Purchase Receipt", "purchase_receipt")),
}


def install_fields():
    from frappe.custom.doctype.custom_field.custom_field import create_custom_fields
    fields = {}
    for doctype in BUSINESS_TYPES:
        if frappe.db.exists("DocType", doctype):
            fields[doctype] = [dict(fieldname="custom_isp_branch", label="ISP Branch", fieldtype="Link",
                                    options="ISP Branch", no_copy=1, in_standard_filter=1)]
    create_custom_fields(fields, update=True)
    # These filters protect large branch directories without changing native books.
    for doctype in BUSINESS_TYPES:
        if frappe.db.has_column(doctype, "custom_isp_branch") and not frappe.db.has_index("tab" + doctype, "isp_business_branch"):
            frappe.db.add_index(doctype, ["custom_isp_branch"], "isp_business_branch")
    for doctype, columns, name in (
        ("ISP Subscription", ["branch", "creation", "name"], "isp_directory_branch"),
        ("ISP Billing Period", ["subscription", "due_date"], "isp_period_subscription"),
    ):
        if frappe.db.exists("DocType", doctype) and not frappe.db.has_index("tab" + doctype, name):
            frappe.db.add_index(doctype, columns, name)


def branch_query(doctype, user=None):
    return access.native_query(doctype, user)


def native_permission(doc, user=None, permission_type=None, ptype=None):
    """ISP scope never grants HR, purchasing or payroll rights on its own."""
    user = user or frappe.session.user
    permission_type = ptype or permission_type or "read"
    branch = doc.get("custom_isp_branch")
    if not branch:
        return bool(access.native_grant(doc.doctype, user, permission_type, doc))
    if not access.roles(user) & access.READ or branch not in access.branches(user):
        return False
    if doc.doctype == "Issue" and permission_type in ("read", "select", "print", "report"):
        return True  # Support read grants are explicit, scoped native DocPerm rows.
    return bool(access.native_grant(doc.doctype, user, permission_type, doc))


def validate_native(doc, method=None):
    """Keep source-linked native records in one immutable branch and company."""
    previous = doc.get_doc_before_save()
    branch = doc.get("custom_isp_branch")
    old_branch = previous.get("custom_isp_branch") if previous else None
    if previous and old_branch != branch:
        frappe.throw("ISP branch cannot change on a saved business record")
    sources = set()
    if doc.get("amended_from"):
        inherited = frappe.db.get_value(doc.doctype, doc.amended_from, "custom_isp_branch")
        if inherited: sources.add(inherited)
    if doc.doctype == "Payroll Entry":
        for row in doc.get("employees") or []:
            inherited = frappe.db.get_value("Employee", row.employee, "custom_isp_branch")
            if inherited: sources.add(inherited)
    for doctype, field in SOURCE_LINKS.get(doc.doctype, ()):
        name = doc.get(field)
        if name:
            value = frappe.db.get_value(doctype, name, "custom_isp_branch")
            if value: sources.add(value)
    if doc.doctype in ("Purchase Receipt", "Purchase Invoice"):
        for row in doc.get("items") or []:
            for doctype, field in (("Purchase Order", "purchase_order"), ("Purchase Receipt", "purchase_receipt")):
                name = row.get(field)
                if name:
                    value = frappe.db.get_value(doctype, name, "custom_isp_branch")
                    if value: sources.add(value)
    if len(sources) > 1 or branch and sources and sources != {branch}:
        frappe.throw("Linked business records must belong to the same ISP branch")
    if sources and not branch:
        if previous: frappe.throw("Linked branch changed. Use a new native document")
        branch = next(iter(sources))
        doc.custom_isp_branch = branch
    if not branch: return  # Existing untagged native ERPNext operations are preserved.
    access.require(branch)
    location = frappe.get_doc("ISP Branch", branch)
    selected_company = frappe.db.get_single_value("ISP Settings", "company")
    if not location.enabled or location.company != selected_company or doc.get("company") != location.company:
        frappe.throw("Use an enabled ISP branch of this document's company")
    if doc.doctype == "Employee" and location.get("hr_branch") and doc.get("branch") != location.hr_branch:
        frappe.throw("Employee HR branch must match its ISP branch")
    if doc.doctype == "Payroll Entry" and location.get("hr_branch") and doc.get("branch") != location.hr_branch:
        frappe.throw("Payroll branch must match its ISP branch")
    if doc.doctype == "Payroll Entry":
        for row in doc.get("employees") or []:
            if frappe.db.get_value("Employee", row.employee, "custom_isp_branch") != branch:
                frappe.throw("Every payroll employee must belong to this ISP branch", frappe.PermissionError)
    if doc.doctype in ("Salary Slip", "Expense Claim") and frappe.db.get_value("Employee", doc.employee, "custom_isp_branch") != branch:
        frappe.throw("Employee belongs to another ISP branch", frappe.PermissionError)


def _native_rows(doctype, branch, fields, filters=None, limit=20):
    if not frappe.has_permission(doctype, "read"): return None
    terms = {"custom_isp_branch": branch, **(filters or {})}
    return frappe.get_list(doctype, filters=terms, fields=fields, order_by="modified desc", limit_page_length=limit)


@frappe.whitelist()
def dashboard(branch):
    access.require(branch)
    location = frappe.get_doc("ISP Branch", branch)
    cards, available = {}, []
    for doctype in BUSINESS_TYPES:
        if not frappe.has_permission(doctype, "read"): continue
        available.append(doctype)
        rows = frappe.get_list(doctype, filters={"custom_isp_branch": branch}, fields=[{"COUNT": "name", "as": "total"}], limit_page_length=1)
        cards[doctype] = int(rows[0].total or 0) if rows else 0
    return {"branch": branch, "company": location.company, "cost_center": location.get("cost_center"),
            "hr_branch": location.get("hr_branch"), "counts": cards, "available": available,
            "purchase_invoices": _native_rows("Purchase Invoice", branch,
                ["name", "supplier_name", "posting_date", "grand_total", "outstanding_amount", "docstatus"], limit=10),
            "payroll": _native_rows("Payroll Entry", branch,
                ["name", "start_date", "end_date", "payroll_frequency", "status", "docstatus"], limit=10),
            "expenses": _native_rows("Expense Claim", branch,
                ["name", "employee_name", "posting_date", "total_claimed_amount", "status"], limit=10)}


def purchase_order_query(user=None): return branch_query("Purchase Order", user)
def purchase_receipt_query(user=None): return branch_query("Purchase Receipt", user)
def purchase_invoice_query(user=None): return branch_query("Purchase Invoice", user)
def stock_entry_query(user=None): return branch_query("Stock Entry", user)
def asset_query(user=None): return branch_query("Asset", user)
def employee_query(user=None): return branch_query("Employee", user)
def payroll_entry_query(user=None): return branch_query("Payroll Entry", user)
def salary_slip_query(user=None): return branch_query("Salary Slip", user)
def expense_claim_query(user=None): return branch_query("Expense Claim", user)


class ScopedPayrollEntry:
    """Keep native payroll actions inside the selected ISP branch.

    HRMS's employee selector intentionally ignores match conditions. Filter its
    result before it becomes a child table or an attendance response.
    """
    def _isp_saved_scope(self):
        # run_doc_method accepts document JSON. A client-provided __islocal
        # flag must not bypass comparison with an existing database record.
        saved = frappe.db.get_value("Payroll Entry", self.name, ["custom_isp_branch"], as_dict=True) if self.name else None
        branch = self.get("custom_isp_branch")
        if saved is not None and (saved.custom_isp_branch or "") != (branch or ""):
            frappe.throw("Reload the saved payroll branch", frappe.PermissionError)
        if branch: access.require(branch)
        return branch

    def _isp_check_employees(self):
        branch = self._isp_saved_scope()
        for row in self.get("employees") or []:
            employee = frappe.get_doc("Employee", row.employee)
            employee.check_permission("read")
            if not branch and employee.get("custom_isp_branch"):
                frappe.throw("Choose the ISP branch before processing tagged employees", frappe.PermissionError)
            if branch and employee.get("custom_isp_branch") != branch:
                frappe.throw("Every payroll employee must belong to this ISP branch", frappe.PermissionError)

    @frappe.whitelist(methods=["POST"])
    def fill_employee_details(self):
        self.check_permission("write")
        branch = self._isp_saved_scope()
        from hrms.payroll.doctype.payroll_entry.payroll_entry import get_employee_list
        candidates = get_employee_list(filters=self.make_filters(), as_dict=True, ignore_match_conditions=True)
        allowed = set(frappe.get_list("Employee", filters={"custom_isp_branch":branch} if branch else {}, pluck="name", limit_page_length=0))
        rows = [row for row in candidates if row.employee in allowed]
        if not rows: frappe.throw("No eligible employees in this ISP branch")
        self.set("employees", rows)
        self.number_of_employees = len(rows)
        self.update_employees_with_withheld_salaries()
        return self.get_employees_with_unmarked_attendance()

    @frappe.whitelist(methods=["POST"])
    def create_salary_slips(self):
        self._isp_check_employees()
        return super().create_salary_slips()

    @frappe.whitelist(methods=["POST"])
    def submit_salary_slips(self):
        self._isp_check_employees()
        return super().submit_salary_slips()

    @frappe.whitelist(methods=["POST"])
    def make_bank_entry(self, for_withheld_salaries=False):
        self._isp_check_employees()
        return super().make_bank_entry(for_withheld_salaries=for_withheld_salaries)
