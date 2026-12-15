"""Native ERPNext invoices/payment entries are the financial source of truth."""
import json
import hashlib
from uuid import uuid4
from datetime import datetime, timedelta
from decimal import Decimal
import frappe
from frappe.utils import getdate, get_datetime, now_datetime
from .logic import period, utc_deadline, digest
from .models import save_internal
from . import permissions as access


def lock(subscription):
    frappe.db.sql("SELECT name FROM `tabISP Subscription` WHERE name=%s FOR UPDATE", subscription)
    return frappe.get_doc("ISP Subscription", subscription)


def configured():
    return bool(frappe.db.get_single_value("ISP Settings", "enabled", cache=False))


def ensure_period(sub, today):
    dates = period(getdate(sub.billing_start), today)
    if not dates:
        return None
    start, end = dates
    return ensure_dates(sub, start, end, today)


def ensure_dates(sub, start, end, today):
    key = sub.external_key + ":" + start.isoformat()
    existing = frappe.db.get_value("ISP Billing Period", {"period_key": key}, "name")
    if existing:
        return frappe.get_doc("ISP Billing Period", existing)
    snapshot = json.loads(sub.plan_snapshot)
    due = end + timedelta(days=int(sub.due_days or 0)) if sub.billing_mode == "Postpaid" else max(start, today)
    row = frappe.new_doc("ISP Billing Period")
    row.update({"subscription": sub.name, "branch": sub.branch, "period_key": key,
                "period_start": start, "period_end": end, "due_date": due})
    save_internal(row)
    invoice = frappe.new_doc("Sales Invoice")
    invoice.flags.isp_internal = True
    posting_date = getdate(now_datetime())
    invoice.update({"company": sub.company, "customer": sub.customer, "currency": "PHP",
                    "posting_date": posting_date, "due_date": max(posting_date, due), "custom_isp_branch": sub.branch,
                    "custom_isp_subscription": sub.name, "custom_isp_period_key": key,
                    "is_pos": 0, "update_stock": 0})
    company = frappe.get_doc("Company", sub.company)
    cost_center = frappe.db.get_value("ISP Branch", sub.branch, "cost_center") or company.cost_center
    invoice.append("items", {"item_code": snapshot["item"], "qty": 1,
                             "rate": Decimal(snapshot["monthly_centavos"]) / 100,
                             "income_account": company.default_income_account,
                             "cost_center": cost_center,
                             "description": snapshot["plan_name"] + " / " + start.isoformat() + " to " + end.isoformat()})
    invoice.set_missing_values()
    invoice.insert(ignore_permissions=True)
    invoice.submit()
    row.invoice = invoice.name
    save_internal(row)
    return row


def settled(invoice):
    if invoice.docstatus != 1 or invoice.is_return or Decimal(str(invoice.grand_total)) <= 0 or Decimal(str(invoice.outstanding_amount)) > 0:
        return False
    # A write-off, credit note, redirect or draft receipt alone is not payment.
    paid = frappe.db.sql("""SELECT COALESCE(SUM(r.allocated_amount),0) FROM `tabPayment Entry Reference` r
        JOIN `tabPayment Entry` p ON p.name=r.parent
        WHERE r.reference_doctype='Sales Invoice' AND r.reference_name=%s
        AND p.docstatus=1 AND p.payment_type='Receive' AND p.party_type='Customer'
        AND p.party=%s AND p.company=%s""", (invoice.name, invoice.customer, invoice.company))[0][0]
    return Decimal(str(paid)) >= Decimal(str(invoice.grand_total))


def eligibility(sub, current, today):
    if sub.closed or sub.manual_hold or sub.installation_status != "Complete" or not current or not current.invoice:
        return None, "hold_or_not_installed"
    invoice = frappe.get_doc("Sales Invoice", current.invoice)
    if invoice.docstatus != 1 or invoice.is_return:
        return None, "invoice_not_submitted"
    if sub.billing_mode == "Prepaid":
        return (getdate(current.period_end), "paid_period") if settled(invoice) else (None, "payment_required")
    # Every past-due period remains a fence; paying another period cannot hide debt.
    periods = frappe.get_all("ISP Billing Period", filters={"subscription": sub.name}, fields=["invoice", "due_date"])
    for row in periods:
        bill = frappe.get_doc("Sales Invoice", row.invoice) if row.invoice else None
        if not bill or bill.docstatus != 1:
            return None, "invoice_not_submitted"
        if not settled(bill) and today >= getdate(row.due_date) + timedelta(days=int(sub.grace_days or 0) + 1):
            return None, "overdue_invoice"
    # Due date is inclusive. At Manila midnight after due+grace the finite grant ends.
    deadline = getdate(current.period_end) if settled(invoice) else getdate(current.due_date) + timedelta(days=int(sub.grace_days or 0) + 1)
    return deadline, "paid_period" if settled(invoice) else "postpaid_due_window"


def reconcile(subscription, today=None):
    from . import bridge
    sub = lock(subscription)
    today = today or getdate(now_datetime())
    current = None
    catchup_complete = True
    if sub.installation_status == "Complete" and sub.billing_start and not sub.closed:
        if sub.billing_mode == "Postpaid":
            anchor = getdate(sub.billing_start)
            cursor = getdate(sub.billing_cursor) if sub.billing_cursor else anchor
            # At most three sequential periods per transaction; never skip an
            # uncreated debt period or grant a new postpaid allowance past it.
            for _ in range(3):
                if cursor > today: break
                start, end = period(anchor, cursor)
                current = ensure_dates(sub, start, end, today)
                cursor = end
            sub.billing_cursor = cursor
            catchup_complete = cursor > today
            if catchup_complete: current = ensure_period(sub, today)
        else:
            current = ensure_period(sub, today)
    deadline, reason = eligibility(sub, current, today)
    if not catchup_complete: deadline, reason = None, "billing_catchup_pending"
    enabled = bool(deadline and deadline > today)
    desired = {"enabled": enabled, "valid_until": utc_deadline(deadline) if enabled else None,
               "reason": reason, "source_document": current.invoice if current and current.invoice else sub.name}
    fingerprint = digest(desired)
    if fingerprint != sub.desired_fingerprint:
        sub.desired_sequence = int(sub.desired_sequence or 0) + 1
        frappe.db.sql("UPDATE `tabISP Outbox` SET state='Superseded' WHERE subscription=%s AND operation='subscriber.entitlement' AND state='Pending' AND sequence<%s",
                      (sub.name, sub.desired_sequence))
        sub.desired_enabled = int(enabled)
        sub.desired_until = datetime.combine(deadline, datetime.min.time()) if enabled else None
        sub.desired_fingerprint = fingerprint
        # Saved state and observed gateway application are deliberately separate.
        sub.observed_fresh = 0
        payload = {"branch_id": frappe.db.get_value("ISP Branch", sub.branch, "external_key"),
                   "external_service_key": sub.external_key, "sequence": sub.desired_sequence, **desired}
        bridge.queue(sub, "subscriber.entitlement", payload, sub.desired_sequence)
    sub.last_reconciled_at, sub.last_error = now_datetime(), ""
    save_internal(sub)
    return sub, current


def validate_native(doc, method=None):
    internal = doc.flags.get("isp_internal")
    old = doc.get_doc_before_save()
    if old:
        for field in ("custom_isp_branch", "custom_isp_external_key", "custom_isp_subscription", "custom_isp_period_key"):
            if doc.meta.has_field(field) and old.get(field) != doc.get(field):
                frappe.throw("ISP ownership mappings cannot change")
    branches = set()
    if doc.get("custom_isp_branch"):
        branches.add(doc.custom_isp_branch)
    customer = doc.customer if doc.doctype == "Sales Invoice" else doc.party if doc.doctype == "Payment Entry" and doc.party_type == "Customer" else None
    customer_branch = frappe.db.get_value("Customer", customer, "custom_isp_branch") if customer else None
    if customer_branch:
        branches.add(customer_branch)
        if not doc.get("custom_isp_branch"): doc.custom_isp_branch = customer_branch
    if doc.doctype == "Sales Invoice":
        if doc.get("custom_isp_period_key") and not doc.get("custom_isp_subscription"):
            frappe.throw("ISP period identifiers require a system-created subscription invoice")
        if doc.get("custom_isp_subscription"):
            subscription_branch = frappe.db.get_value("ISP Subscription", doc.custom_isp_subscription, "branch")
            if not subscription_branch: frappe.throw("ISP subscription was not found")
            branches.add(subscription_branch)
            if not doc.get("custom_isp_branch"): doc.custom_isp_branch = subscription_branch
    if doc.doctype == "Payment Entry":
        for row in doc.references:
            if row.reference_doctype in ("Sales Invoice", "Purchase Invoice", "Purchase Order"):
                branch = frappe.db.get_value(row.reference_doctype, row.reference_name, "custom_isp_branch")
                if not internal:
                    frappe.get_doc(row.reference_doctype, row.reference_name).check_permission("read")
                if branch: branches.add(branch)
        if len(branches) > 1: frappe.throw("One ISP branch per payment entry")
        if branches: doc.custom_isp_branch = next(iter(branches))
    if not branches:
        if not internal and not access.native_grant(doc.doctype, permission_type="create" if doc.is_new() else "write", doc=doc):
            frappe.throw("Native ERP permission is required for unassigned records", frappe.PermissionError)
        return
    if len(branches) > 1: frappe.throw("Customer and document ISP branches must match")
    branch = next(iter(branches))
    if not internal: access.require(branch, access.FINANCE)
    if doc.get("company") and doc.company != frappe.db.get_value("ISP Branch", branch, "company"):
        frappe.throw("ISP company mismatch")
    if doc.doctype == "Sales Invoice" and doc.custom_isp_subscription:
        sub = frappe.get_doc("ISP Subscription", doc.custom_isp_subscription)
        if sub.branch != branch or sub.customer != doc.customer: frappe.throw("Invoice subscription mismatch")
        if not internal and doc.is_new():
            previous = frappe.db.get_value("ISP Billing Period", {"subscription": sub.name, "invoice": doc.amended_from}, "name") if doc.amended_from else None
            if not previous or frappe.db.get_value("Sales Invoice", doc.amended_from, "docstatus") != 2:
                frappe.throw("ISP period invoices are created by installation or recurring billing")
            # Native amendment retains the unique period row; the cancelled invoice
            # keeps its immutable original key, and the replacement gets no new term.
            doc.custom_isp_period_key = None


def financial_event(doc, method=None):
    subscriptions = set()
    if doc.doctype == "Sales Invoice" and doc.get("custom_isp_subscription"):
        subscriptions.add(doc.custom_isp_subscription)
        if doc.docstatus == 1 and doc.amended_from:
            lock(doc.custom_isp_subscription)
            period_name = frappe.db.get_value("ISP Billing Period", {"subscription": doc.custom_isp_subscription, "invoice": doc.amended_from}, "name")
            if not period_name: frappe.throw("This billing period already has a replacement invoice")
            row = frappe.get_doc("ISP Billing Period", period_name)
            row.invoice = doc.name
            save_internal(row)
    if doc.doctype == "Payment Entry":
        for row in doc.references:
            if row.reference_doctype == "Sales Invoice":
                sub = frappe.db.get_value("Sales Invoice", row.reference_name, "custom_isp_subscription")
                if sub: subscriptions.add(sub)
    for name in subscriptions:
        frappe.enqueue("kingslink_isp.billing.reconcile_job", subscription=name, enqueue_after_commit=True)


def reconcile_job(subscription):
    if not configured(): return
    reconcile(subscription)


def sweep_candidates(started, cursor_created=None, cursor_name="", limit=100):
    """Stable creation/name cursor: modified/payment activity cannot starve a row."""
    return frappe.db.sql("""SELECT name,creation FROM `tabISP Subscription`
        WHERE installation_status='Complete' AND creation<=%s
        AND (%s IS NULL OR creation>%s OR (creation=%s AND name>%s))
        ORDER BY creation,name LIMIT %s""", (started, cursor_created, cursor_created, cursor_created, cursor_name, limit), as_dict=True)


def sweep_checkpoint(values):
    frappe.db.set_single_value("ISP Settings", values, update_modified=False)


def tick(sweep_id=None, expected_cursor=None):
    """A recoverable sweep, at most 100 accounts per job, one commit per account.

    Session-level mutex survives those commits and is released on process loss.
    A cron resumes a stranded cursor; fresh after-commit jobs drain normal batches.
    """
    if not configured(): return {"state": "disabled", "processed": 0}
    mutex = "isp-billing-" + hashlib.sha256(frappe.local.site.encode()).hexdigest()[:40]
    if not frappe.db.sql("SELECT GET_LOCK(%s,0)", mutex)[0][0]:
        return {"state": "busy", "processed": 0}
    old_timeout, continuation = None, None
    try:
        old_timeout = frappe.db.sql("SELECT @@SESSION.innodb_lock_wait_timeout")[0][0]
        frappe.db.sql("SET SESSION innodb_lock_wait_timeout=3")
        settings = frappe.get_single("ISP Settings")
        if sweep_id and (settings.billing_sweep_id != sweep_id or settings.billing_sweep_state != "Running" or (settings.billing_sweep_cursor_name or "") != (expected_cursor or "")):
            return {"state": "stale", "processed": 0}
        if settings.billing_sweep_state != "Running":
            settings.billing_sweep_id, settings.billing_sweep_started_at = str(uuid4()), now_datetime()
            settings.billing_sweep_cursor_created, settings.billing_sweep_cursor_name = None, ""
            sweep_checkpoint({"billing_sweep_id": settings.billing_sweep_id, "billing_sweep_started_at": settings.billing_sweep_started_at,
                              "billing_sweep_cursor_created": None, "billing_sweep_cursor_name": "", "billing_sweep_state": "Running"})
            frappe.db.commit()
        rows = sweep_candidates(settings.billing_sweep_started_at, settings.billing_sweep_cursor_created, settings.billing_sweep_cursor_name or "")
        for row in rows:
            try:
                reconcile(row.name)
            except Exception:
                frappe.db.rollback()
                try:
                    frappe.db.set_value("ISP Subscription", row.name, "last_error", "Billing reconciliation failed; review native documents")
                except Exception:
                    frappe.db.rollback()
            # Failed/locked accounts do not starve later accounts; next cron retries
            # them in the next sweep. No financial fact or grant is fabricated.
            sweep_checkpoint({"billing_sweep_cursor_created": row.creation, "billing_sweep_cursor_name": row.name})
            frappe.enqueue("kingslink_isp.bridge.status_job", subscription=row.name, queue="short", enqueue_after_commit=True)
            frappe.db.commit()
        more = len(rows) == 100
        if more:
            last = rows[-1]
            continuation = {"sweep_id": settings.billing_sweep_id, "expected_cursor": last.name}
        else:
            sweep_checkpoint({"billing_sweep_state": "Complete", "last_worker_at": now_datetime()})
        result = {"state": "Running" if more else "Complete", "processed": len(rows)}
    finally:
        if old_timeout is not None:
            # Only the worker's own connection setting is changed and restored.
            frappe.db.sql("SET SESSION innodb_lock_wait_timeout=%s", int(old_timeout))
        frappe.db.sql("SELECT RELEASE_LOCK(%s)", mutex)
    if continuation:
        job_id = "isp-billing-" + hashlib.sha256((continuation["sweep_id"] + ":" + continuation["expected_cursor"]).encode()).hexdigest()
        frappe.enqueue("kingslink_isp.billing.tick", queue="long", timeout=600,
                       job_id=job_id, deduplicate=True, enqueue_after_commit=True, **continuation)
    # The mutex is released before callbacks can start the next job.
    frappe.db.commit()
    return result
