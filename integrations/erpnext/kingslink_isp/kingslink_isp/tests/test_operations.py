"""Native disposable-site operations acceptance; no device/stock/provider writes.

bench --site <qa> run-tests --app kingslink_isp --module kingslink_isp.tests.test_operations
"""
from uuid import uuid4
from unittest.mock import patch
import frappe
from frappe.tests import IntegrationTestCase
from kingslink_isp import operations as ops, api
from kingslink_isp.tests import test_flow as flow


class TestISPOperations(IntegrationTestCase):
    setUp = flow.TestISPFlow.setUp
    onboard = flow.TestISPFlow.onboard

    def request(self): return str(uuid4())

    def create_job(self, subscription, kind="Installation", **kwargs):
        return ops.create_work_order(self.request(), subscription, kind, "QA fictional field work", **kwargs)

    def fiber(self, branch=None, capacity=2):
        branch = branch or self.branch
        parent = None
        for kind in ("OLT", "PON", "FDT", "NAP"):
            value = ops.save_fiber_node(self.request(), branch, kind, "QA " + kind, parent=parent,
                                        capacity=capacity if kind == "NAP" else 0)
            parent = value["node"]
        return parent

    def user(self, role="ISP Operator", branch=None):
        user = frappe.get_doc({"doctype": "User", "email": "qa-ops-" + uuid4().hex[:8] + "@example.com",
                               "first_name": "QA operator", "send_welcome_email": 0,
                               "roles": [{"role": role}]}).insert(ignore_permissions=True)
        if branch:
            frappe.get_doc({"doctype": "ISP Branch Access", "branch": branch, "user": user.name}).insert()
        return user.name

    def test_installation_job_reuses_billing_boundary_and_exact_completion_retry(self):
        onboard, _ = self.onboard()
        args = {"request_id": self.request(), "subscription": onboard["subscription"], "kind": "Installation",
                "subject": "QA install", "assignee": "Administrator"}
        job = ops.create_work_order(**args)
        self.assertEqual(ops.create_work_order(**args)["work_order"], job["work_order"])
        with self.assertRaises(frappe.ValidationError): ops.create_work_order(**{**args, "subject": "Changed request"})
        with self.assertRaises(frappe.ValidationError): self.create_job(onboard["subscription"])
        self.assertFalse(frappe.db.exists("ISP Billing Period", {"subscription": onboard["subscription"]}))
        started = ops.update_work_order(self.request(), job["work_order"], 1, "start", notes="QA technician on site")
        completion = {"request_id": self.request(), "work_order": job["work_order"], "expected_revision": started["revision"],
                      "action": "complete", "notes": "QA documented installation, no physical hardware used",
                      "expected_configuration_revision": api.subscription_status(onboard["subscription"])["configuration_revision"]}
        value = ops.update_work_order(**completion)
        self.assertEqual(value["installation"]["subscription"], onboard["subscription"])
        self.assertTrue(value["installation"]["invoice"])
        self.assertFalse(api.subscription_status(onboard["subscription"])["desired_enabled"], "Installation is not payment")
        counts = tuple(frappe.db.count(t) for t in ("ISP Billing Period", "Sales Invoice", "ISP Outbox", "ISP Operation Request"))
        with patch("kingslink_isp.api.complete_installation", side_effect=AssertionError("Replay must not reinstall")):
            replay = ops.update_work_order(**completion)
        self.assertTrue(replay["replayed"])
        self.assertEqual(tuple(frappe.db.count(t) for t in ("ISP Billing Period", "Sales Invoice", "ISP Outbox", "ISP Operation Request")), counts)
        self.assertEqual(frappe.db.get_value("ISP Work Order", job["work_order"], "status"), "Completed")
        with self.assertRaises(frappe.ValidationError): ops.update_work_order(self.request(), job["work_order"], value["revision"], "cancel", notes="QA cannot cancel completed work")

    def test_repair_cancel_schedule_assignment_and_stale_revision(self):
        result, _ = self.onboard()
        user = self.user(branch=self.branch)
        job = self.create_job(result["subscription"], kind="Repair")
        with self.assertRaises(frappe.ValidationError): ops.update_work_order(self.request(), job["work_order"], 1, "start", notes="QA no technician")
        scheduled = ops.update_work_order(self.request(), job["work_order"], 1, "schedule", notes="QA scheduling", assignee=user, scheduled_at="2030-01-01 09:00:00")
        with self.assertRaises(frappe.TimestampMismatchError): ops.update_work_order(self.request(), job["work_order"], 1, "cancel", notes="QA stale editor")
        cancelled = ops.update_work_order(self.request(), job["work_order"], scheduled["revision"], "cancel", notes="QA customer cancellation")
        self.assertEqual(cancelled["revision"], 3)
        self.assertFalse(frappe.db.exists("ISP Billing Period", {"subscription": result["subscription"]}))
        with self.assertRaises(frappe.ValidationError): ops.update_work_order(self.request(), job["work_order"], 3, "start", notes="QA cancelled work")
        unassigned = self.user()
        with self.assertRaises(frappe.ValidationError): self.create_job(result["subscription"], "Repair", assignee=unassigned)
        record = frappe.get_doc("ISP Work Order", job["work_order"])
        record.status = "Completed"
        with self.assertRaises(frappe.PermissionError): record.save(ignore_permissions=True)

    def test_fiber_reservation_capacity_release_and_coordinates(self):
        first, _ = self.onboard()
        second, _ = self.onboard()
        nap = self.fiber(capacity=2)
        args = {"request_id": self.request(), "subscription": first["subscription"], "nap": nap, "port": 1,
                "latitude": "10.31", "longitude": "123.89"}
        reserved = ops.reserve_fiber(**args)
        self.assertEqual(ops.reserve_fiber(**args)["connection"], reserved["connection"])
        with self.assertRaises(frappe.ValidationError): ops.reserve_fiber(self.request(), second["subscription"], nap, 1)
        with self.assertRaises(frappe.ValidationError): ops.reserve_fiber(self.request(), first["subscription"], nap, 2)
        with self.assertRaises(frappe.ValidationError): ops.reserve_fiber(self.request(), second["subscription"], nap, 3)
        connected = ops.transition_fiber(self.request(), reserved["connection"], 1, "Connected")
        with self.assertRaises(frappe.TimestampMismatchError): ops.transition_fiber(self.request(), reserved["connection"], 1, "Released")
        ops.transition_fiber(self.request(), reserved["connection"], connected["revision"], "Released")
        new = ops.reserve_fiber(self.request(), second["subscription"], nap, 1)
        self.assertNotEqual(new["connection"], reserved["connection"])
        row = frappe.get_doc("ISP Fiber Connection", reserved["connection"])
        self.assertEqual(round(row.latitude, 2), 10.31)
        self.assertFalse(row.slot_key)
        self.assertFalse(frappe.db.get_value("ISP Fiber Connection", new["connection"], "has_coordinates"))
        node = frappe.get_doc("ISP Fiber Node", nap)
        with self.assertRaises(frappe.ValidationError): ops.save_fiber_node(self.request(), self.branch, "NAP", "QA smaller", parent=node.parent_node, capacity=0, node=nap, expected_revision=1)
        with self.assertRaises(frappe.ValidationError): ops.save_fiber_node(self.request(), self.branch, "NAP", "QA wrong parent", parent=node.parent_node, capacity=2, latitude=91, longitude=0)
        with self.assertRaises(frappe.ValidationError): ops.save_fiber_node(self.request(), self.branch, "FDT", "QA skipped hierarchy", parent=nap)

    def test_branch_roles_cross_scope_and_request_actor_fence(self):
        result, _ = self.onboard()
        job = self.create_job(result["subscription"], "Repair", assignee="Administrator")
        request = self.request()
        operator = self.user(branch=self.branch)
        viewer = self.user("ISP Viewer", branch=self.branch)
        outsider = self.user()
        for user in (viewer, outsider):
            frappe.set_user(user)
            with self.assertRaises(frappe.PermissionError): ops.create_work_order(request, result["subscription"], "Repair", "QA denied work")
        frappe.set_user(outsider)
        with self.assertRaises(frappe.PermissionError): ops.dashboard(self.branch)
        with self.assertRaises(frappe.PermissionError): ops.work_order_detail(job["work_order"])
        self.assertFalse(frappe.has_permission("ISP Work Order", "read", doc=frappe.get_doc("ISP Work Order", job["work_order"])))
        self.assertEqual(frappe.get_list("ISP Work Order", filters={"name": job["work_order"]}, pluck="name"), [])
        frappe.set_user(operator)
        value = ops.create_work_order(request, result["subscription"], "Repair", "QA assigned operator work")
        self.assertTrue(value["work_order"])
        with self.assertRaises(frappe.PermissionError): ops.save_fiber_node(self.request(), self.branch, "OLT", "QA owner only")
        self.assertEqual(ops.dashboard(self.branch)["work_orders"][0]["branch"], self.branch)
        frappe.set_user("Administrator")
        with self.assertRaises(frappe.ValidationError): ops.create_work_order(request, result["subscription"], "Repair", "QA assigned operator work")

    def test_native_support_issue_reply_resolve_reopen_and_job_link(self):
        sub, _ = self.onboard()
        args = {"request_id": self.request(), "subscription": sub["subscription"], "subject": "QA outage report", "description": "QA fictional fault\nNo actual customer report"}
        issue = ops.create_issue(**args)
        self.assertEqual(ops.create_issue(**args)["issue"], issue["issue"])
        job = self.create_job(sub["subscription"], "Repair", issue=issue["issue"])
        self.assertEqual(frappe.db.get_value("ISP Work Order", job["work_order"], "issue"), issue["issue"])
        reply = ops.update_issue(self.request(), issue["issue"], issue["modified"], "reply", "QA troubleshooting reply")
        with self.assertRaises(frappe.TimestampMismatchError): ops.update_issue(self.request(), issue["issue"], issue["modified"], "resolve", "QA stale resolution")
        resolved = ops.update_issue(self.request(), issue["issue"], reply["modified"], "resolve", "QA fictional repair complete")
        self.assertEqual(frappe.db.get_value("Issue", issue["issue"], "status"), "Resolved")
        ops.update_issue(self.request(), issue["issue"], resolved["modified"], "reopen", "QA customer follow-up")
        self.assertEqual(frappe.db.get_value("Issue", issue["issue"], "status"), "Open")
        other, _ = self.onboard()
        with self.assertRaises(frappe.ValidationError): self.create_job(other["subscription"], "Repair", issue=issue["issue"])

    def test_material_serial_native_link_does_not_post_stock(self):
        setting = "enable_serial_and_batch_no_for_item"
        self.assertTrue(frappe.get_meta("Stock Settings").has_field(setting))
        previous = frappe.db.sql("SELECT value FROM `tabSingles` WHERE doctype=%s AND field=%s", ("Stock Settings", setting))
        # ERPNext v16 requires the owner to activate native serial inventory.
        # This disposable fixture enables it only inside the rollback transaction;
        # Item and Serial No still run their real native validations.
        frappe.db.set_single_value("Stock Settings", setting, 1, update_modified=False)
        frappe.clear_document_cache("Stock Settings", "Stock Settings")
        try:
            sub, _ = self.onboard()
            job = self.create_job(sub["subscription"], "Repair")
            code = "QA-ONU-" + uuid4().hex[:8]
            item = frappe.get_doc({"doctype": "Item", "item_code": code, "item_name": "QA serialized ONU", "item_group": frappe.db.get_value("Item Group", {"is_group": 0}, "name"), "stock_uom": "Nos", "is_stock_item": 1, "has_serial_no": 1}).insert()
            serial = frappe.get_doc({"doctype": "Serial No", "serial_no": "QA-SN-" + uuid4().hex[:8], "item_code": item.name, "company": "Kingslink", "customer": sub["customer"]}).insert()
            before = (frappe.db.count("Stock Entry"), frappe.db.count("Stock Ledger Entry"))
            args = {"request_id": self.request(), "work_order": job["work_order"], "expected_revision": 1, "item": item.name, "serial_no": serial.name}
            value = ops.link_work_material(**args)
            self.assertEqual(ops.link_work_material(**args)["revision"], value["revision"])
            self.assertEqual((frappe.db.count("Stock Entry"), frappe.db.count("Stock Ledger Entry")), before)
            self.assertEqual(ops.work_order_detail(job["work_order"])["materials"][0]["serial_no"], serial.name)
            with self.assertRaises(frappe.ValidationError): ops.link_work_material(self.request(), job["work_order"], value["revision"], item.name, serial_no=serial.name)
            with self.assertRaises(frappe.ValidationError): ops.link_work_material(self.request(), job["work_order"], value["revision"], self.plan, serial_no=serial.name)
        finally:
            if previous:
                frappe.db.set_single_value("Stock Settings", setting, previous[0][0], update_modified=False)
            else:
                frappe.db.delete("Singles", {"doctype": "Stock Settings", "field": setting})
            frappe.clear_document_cache("Stock Settings", "Stock Settings")

    def test_request_and_effect_roll_back_together_then_same_uuid_can_retry(self):
        result, _ = self.onboard()
        args = {"request_id": self.request(), "subscription": result["subscription"], "kind": "Repair", "subject": "QA atomic failure"}
        before = (frappe.db.count("ISP Work Order"), frappe.db.count("ISP Operation Request"))
        original_save = ops.save
        def failure(doc):
            if doc.doctype == "ISP Operation Request": raise frappe.ValidationError("QA request persistence fault")
            return original_save(doc)
        frappe.db.savepoint("isp_operations_qa")
        with patch.object(ops, "save", side_effect=failure):
            with self.assertRaises(frappe.ValidationError): ops.create_work_order(**args)
        frappe.db.rollback(save_point="isp_operations_qa")
        self.assertEqual((frappe.db.count("ISP Work Order"), frappe.db.count("ISP Operation Request")), before)
        value = ops.create_work_order(**args)
        self.assertFalse(value["replayed"])
        self.assertEqual(ops.create_work_order(**args)["work_order"], value["work_order"])

    def test_competing_native_transaction_cannot_enter_reserved_branch(self):
        import pymysql
        import time
        result, _ = self.onboard()
        nap = self.fiber(capacity=1)
        ops.reserve_fiber(self.request(), result["subscription"], nap, 1)
        other = pymysql.connect(host=frappe.conf.db_host or "127.0.0.1", port=int(frappe.conf.db_port or 3306),
                                user=frappe.conf.db_user or frappe.conf.db_name,
                                password=frappe.conf.db_password, database=frappe.conf.db_name)
        try:
            with other.cursor() as cursor:
                cursor.execute("SET SESSION innodb_lock_wait_timeout=1")
                started = time.monotonic()
                with self.assertRaises(pymysql.err.OperationalError) as error:
                    cursor.execute("SELECT name FROM `tabISP Branch` WHERE name=%s FOR UPDATE", self.branch)
                self.assertEqual(error.exception.args[0], 1205)
                self.assertLess(time.monotonic() - started, 3)
        finally:
            other.rollback()
            other.close()
        # Database uniqueness remains a second fence for slot/subscriber claims.
        indexes = frappe.db.sql("SHOW INDEX FROM `tabISP Fiber Connection`", as_dict=True)
        unique_columns = {row.Column_name for row in indexes if not row.Non_unique}
        self.assertTrue({"slot_key", "subscriber_key"}.issubset(unique_columns))

    def test_close_pending_installation_cancels_install_but_preserves_repair_cleanup(self):
        result, _ = self.onboard(create_installation_work=1)
        repair = self.create_job(result["subscription"], "Repair")
        before = tuple(frappe.db.count(t) for t in ("Sales Invoice", "Payment Entry", "GL Entry", "ISP Billing Period"))
        value = ops.close_subscription(self.request(), result["subscription"], 1, "QA contract cancelled before installation", 1)
        self.assertTrue(value["status"]["closed"])
        self.assertFalse(value["status"]["desired_enabled"])
        self.assertEqual(value["cancelled_installations"], [result["work_order"]])
        self.assertEqual(frappe.db.get_value("ISP Work Order", result["work_order"], "status"), "Cancelled")
        self.assertEqual(frappe.db.get_value("ISP Work Order", repair["work_order"], "status"), "Open")
        self.assertTrue(frappe.db.exists("Customer", result["customer"]))
        self.assertEqual(tuple(frappe.db.count(t) for t in ("Sales Invoice", "Payment Entry", "GL Entry", "ISP Billing Period")), before)
        with self.assertRaises(frappe.ValidationError): self.create_job(result["subscription"], "Repair")
        with self.assertRaises(frappe.ValidationError): api.complete_installation(result["subscription"], evidence="QA closed cannot install", expected_configuration_revision=value["status"]["configuration_revision"])

    def test_close_service_cas_confirmation_exact_retry_and_financial_preservation(self):
        result, _ = self.onboard()
        installed = flow.TestISPFlow.install(self, result)
        version = api.subscription_status(result["subscription"])["configuration_revision"]
        args = {"request_id": self.request(), "subscription": result["subscription"], "expected_configuration_revision": version,
                "reason": "QA owner contract closure preserves debt", "confirmed": 1}
        for patch_values in ({"confirmed": 0}, {"reason": "short"}, {"expected_configuration_revision": version - 1}):
            with self.assertRaises(frappe.ValidationError): ops.close_subscription(**{**args, **patch_values, "request_id": self.request()})
        before = tuple(frappe.db.count(t) for t in ("Sales Invoice", "Payment Entry", "GL Entry", "ISP Billing Period"))
        original = frappe.get_doc("Sales Invoice", installed["invoice"])
        balance = original.outstanding_amount
        closed = ops.close_subscription(**args)
        self.assertEqual(closed["status"]["configuration_revision"], version + 1)
        self.assertEqual(tuple(frappe.db.count(t) for t in ("Sales Invoice", "Payment Entry", "GL Entry", "ISP Billing Period")), before)
        self.assertEqual(frappe.db.get_value("Sales Invoice", original.name, "outstanding_amount"), balance)
        self.assertEqual(frappe.db.get_value("Sales Invoice", original.name, "docstatus"), 1)
        with patch("kingslink_isp.billing.reconcile", side_effect=AssertionError("Exact closure replay must be read-only")):
            replay = ops.close_subscription(**args)
        self.assertTrue(replay["replayed"])
        with self.assertRaises(frappe.ValidationError): ops.close_subscription(**{**args, "reason": "Changed retry reason is forbidden"})
        comments = frappe.get_all("Comment", filters={"reference_doctype": "ISP Subscription", "reference_name": result["subscription"], "comment_type": "Info"}, pluck="content")
        self.assertEqual(sum("Service closed by" in value for value in comments), 1)

    def test_closed_service_receives_payment_but_hold_release_never_reconnects_or_bills(self):
        from datetime import timedelta
        from frappe.utils import getdate, now_datetime
        from kingslink_isp import billing
        result, _ = self.onboard()
        installed = flow.TestISPFlow.install(self, result)
        version = api.subscription_status(result["subscription"])["configuration_revision"]
        held = api.set_hold(result["subscription"], held=1, reason="QA hold before contract closure", expected_configuration_revision=version)
        closed = ops.close_subscription(self.request(), result["subscription"], held["configuration_revision"], "QA final termination with outstanding debt", 1)
        invoice = frappe.get_doc("Sales Invoice", installed["invoice"])
        flow.TestISPFlow.receipt(self, invoice.name, invoice.grand_total)
        state, _ = billing.reconcile(result["subscription"])
        self.assertTrue(state.closed)
        self.assertFalse(state.desired_enabled)
        before = frappe.db.count("ISP Billing Period", {"subscription": state.name})
        released = api.set_hold(state.name, held=0, reason="QA clearing hold does not reopen contract", expected_configuration_revision=closed["status"]["configuration_revision"])
        self.assertTrue(released["closed"])
        self.assertFalse(released["desired_enabled"])
        state, _ = billing.reconcile(state.name, today=getdate(now_datetime()) + timedelta(days=400))
        self.assertFalse(state.desired_enabled)
        self.assertEqual(frappe.db.count("ISP Billing Period", {"subscription": state.name}), before)
        state.closed = 0
        with self.assertRaises(frappe.ValidationError): state.save()

    def test_only_owner_can_close_even_with_assigned_branch(self):
        result, _ = self.onboard()
        before = (frappe.db.count("ISP Operation Request"), frappe.db.count("ISP Outbox"))
        for role in ("ISP Viewer", "ISP Operator", "ISP Finance"):
            user = self.user(role, branch=self.branch)
            frappe.set_user(user)
            with self.assertRaises(frappe.PermissionError): ops.close_subscription(self.request(), result["subscription"], 1, "QA unauthorized close denied", 1)
            frappe.set_user("Administrator")
        self.assertFalse(frappe.db.get_value("ISP Subscription", result["subscription"], "closed"))
        self.assertEqual((frappe.db.count("ISP Operation Request"), frappe.db.count("ISP Outbox")), before)

    def test_close_in_progress_installation_fences_stale_completion(self):
        result, _ = self.onboard(create_installation_work=1)
        scheduled = ops.update_work_order(self.request(), result["work_order"], 1, "schedule", notes="QA technician appointment", assignee="Administrator", scheduled_at="2030-01-01 09:00:00")
        started = ops.update_work_order(self.request(), result["work_order"], scheduled["revision"], "start", notes="QA installer started")
        value = ops.close_subscription(self.request(), result["subscription"], 1, "QA customer terminated during installation", True)
        self.assertEqual(value["status"]["configuration_revision"], 2)
        with self.assertRaises(frappe.ValidationError): ops.update_work_order(self.request(), result["work_order"], started["revision"], "complete", notes="QA stale installer must not start billing", expected_configuration_revision=1)
        self.assertFalse(frappe.db.exists("ISP Billing Period", {"subscription": result["subscription"]}))

    def test_existing_service_can_close_on_a_disabled_gateway_without_new_mapping(self):
        result, _ = self.onboard()
        gateway = frappe.get_doc("ISP Gateway",self.gateway)
        gateway.enabled=0
        gateway.save()
        sub = frappe.get_doc("ISP Subscription",result["subscription"])
        sub.phone="Unclosed disabled gateway is still restricted"
        with self.assertRaises(frappe.ValidationError): sub.save()
        closed = ops.close_subscription(self.request(),result["subscription"],1,"QA retire service on disabled gateway",1)
        self.assertTrue(closed["status"]["closed"])
        self.assertFalse(closed["status"]["desired_enabled"])
        self.assertFalse(frappe.db.get_value("ISP Gateway",self.gateway,"enabled"))
        self.assertFalse(frappe.db.exists("ISP Billing Period",{"subscription":result["subscription"]}))
        with self.assertRaises(frappe.ValidationError): self.onboard()
