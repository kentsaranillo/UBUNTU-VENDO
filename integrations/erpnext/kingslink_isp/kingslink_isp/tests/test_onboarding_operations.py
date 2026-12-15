"""Rollback-only onboarding -> installation work acceptance; no device requests."""
import hashlib
import hmac
from uuid import UUID, uuid4, uuid5
from unittest.mock import patch
import frappe
from frappe.tests import IntegrationTestCase
from frappe.utils.password import get_encryption_key
from kingslink_isp import api, operations as ops
from kingslink_isp.logic import digest
from kingslink_isp.tests import test_flow as flow


class TestOnboardingOperations(IntegrationTestCase):
    setUp = flow.TestISPFlow.setUp

    def args(self, **kwargs):
        return {"request_id": str(uuid4()), "branch": self.branch, "plan": self.plan, "gateway": self.gateway,
                "customer_name": "QA automatic installation", "billing_mode": "Prepaid", "account_mode": "auto", **kwargs}

    def counts(self):
        return tuple(frappe.db.count(name) for name in ("Customer", "ISP Subscription", "ISP Work Order", "ISP Operation Request", "ISP Outbox", "ISP Billing Period", "Sales Invoice"))

    def test_default_creates_one_unassigned_job_without_billing_or_access(self):
        args = self.args()
        result = api.onboard(**args)
        self.assertTrue(result["work_order"])
        sub = frappe.get_doc("ISP Subscription", result["subscription"])
        job = frappe.get_doc("ISP Work Order", result["work_order"])
        self.assertEqual(sub.installation_work_order, job.name)
        self.assertEqual(sub.onboard_installation_work_order, job.name)
        self.assertEqual(sub.configuration_revision, 1, "Internal work linkage is not a subscriber configuration edit")
        self.assertEqual((job.subscription, job.customer, job.branch, job.kind, job.status), (sub.name, sub.customer, self.branch, "Installation", "Open"))
        self.assertFalse(job.assignee)
        self.assertFalse(sub.desired_enabled)
        self.assertFalse(frappe.db.exists("ISP Billing Period", {"subscription": sub.name}))
        derived = str(uuid5(UUID(args["request_id"]), "installation-work-order"))
        self.assertTrue(frappe.db.exists("ISP Operation Request", {"request_id": derived, "operation": "work.create"}))
        before, modified = self.counts(), sub.modified
        replay = api.onboard(**args)
        self.assertTrue(replay["replayed"])
        self.assertEqual(replay["work_order"], job.name)
        self.assertEqual(self.counts(), before)
        self.assertEqual(frappe.db.get_value("ISP Subscription", sub.name, "modified"), modified)
        for flag in (0, 1):
            with self.assertRaises(frappe.ValidationError): api.onboard(**{**args, "create_installation_work": flag})

    def test_explicit_opt_out_and_legacy_omitted_option_replay_are_stable(self):
        args = self.args(create_installation_work=0)
        result = api.onboard(**args)
        self.assertFalse(result["work_order"])
        self.assertFalse(frappe.db.exists("ISP Work Order", {"subscription": result["subscription"]}))
        self.assertFalse(api.onboard(**args)["work_order"])
        with self.assertRaises(frappe.ValidationError): api.onboard(**{**args, "create_installation_work": 1})
        # Rehearse a private pre-feature row with the historical fingerprint.
        legacy = {"branch": self.branch, "plan": self.plan, "gateway": self.gateway, "customer_name": args["customer_name"], "billing_mode": "Prepaid",
                  "billing_start": None, "username": None, "mac_address": None, "phone": None, "address": None, "account_mode": "auto", "ip_address": None,
                  "credential_verifier": hmac.new(get_encryption_key().encode(), b"", hashlib.sha256).hexdigest(), "actor": "Administrator"}
        frappe.db.set_value("ISP Subscription", result["subscription"], "onboard_fingerprint", digest(legacy), update_modified=False)
        args.pop("create_installation_work")
        before = self.counts()
        replay = api.onboard(**args)
        self.assertTrue(replay["replayed"])
        self.assertFalse(replay["work_order"], "Legacy retry must not retroactively create an installation")
        self.assertEqual(self.counts(), before)
        for flag in (-1, 2, "yes"):
            with self.assertRaises(frappe.ValidationError): api.onboard(**self.args(create_installation_work=flag))

    def test_cancel_replacement_keeps_original_onboard_reply(self):
        args = self.args()
        result = api.onboard(**args)
        original = result["work_order"]
        ops.update_work_order(str(uuid4()), original, 1, "cancel", notes="QA customer rescheduled installation")
        replacement = ops.create_work_order(str(uuid4()), result["subscription"], "Installation", "QA replacement installation")
        sub = frappe.get_doc("ISP Subscription", result["subscription"])
        self.assertEqual(sub.installation_work_order, replacement["work_order"])
        self.assertEqual(sub.onboard_installation_work_order, original)
        self.assertEqual(sub.configuration_revision, 1)
        self.assertEqual(api.onboard(**args)["work_order"], original)
        sub.installation_work_order = original
        with self.assertRaises(frappe.ValidationError): sub.save()

    def test_linked_installation_requires_job_completion_and_replays_read_only(self):
        result = api.onboard(**self.args())
        sub = frappe.get_doc("ISP Subscription", result["subscription"])
        with self.assertRaises(frappe.PermissionError):
            api.complete_installation(sub.name, expected_configuration_revision=1, evidence="QA direct linked install must fail", request_id=str(uuid4()))
        scheduled = ops.update_work_order(str(uuid4()), result["work_order"], 1, "schedule", notes="QA assigned installer", assignee="Administrator", scheduled_at="2030-01-01 09:00:00")
        started = ops.update_work_order(str(uuid4()), result["work_order"], scheduled["revision"], "start", notes="QA technician started install")
        args = {"request_id": str(uuid4()), "work_order": result["work_order"], "expected_revision": started["revision"], "action": "complete",
                "notes": "QA verified installation checklist, no real device operation", "expected_configuration_revision": 1}
        value = ops.update_work_order(**args)
        self.assertTrue(value["installation"]["invoice"])
        self.assertFalse(frappe.flags.get("isp_work_completion"))
        self.assertFalse(api.subscription_status(sub.name)["desired_enabled"])
        before = self.counts()
        with patch("kingslink_isp.billing.reconcile", side_effect=AssertionError("Replay must not reconcile")):
            replay = api.complete_installation(sub.name, expected_configuration_revision=1, evidence=args["notes"], request_id=args["request_id"])
        self.assertTrue(replay["replayed"])
        self.assertEqual(self.counts(), before)

    def test_work_context_restores_on_error_and_atomic_onboard_failure_retries(self):
        result = api.onboard(**self.args())
        scheduled = ops.update_work_order(str(uuid4()), result["work_order"], 1, "schedule", notes="QA installer schedule", assignee="Administrator", scheduled_at="2030-01-01 09:00:00")
        started = ops.update_work_order(str(uuid4()), result["work_order"], scheduled["revision"], "start", notes="QA work started")
        args = {"request_id": str(uuid4()), "work_order": result["work_order"], "expected_revision": started["revision"], "action": "complete",
                "notes": "QA completion should preserve original server scope", "expected_configuration_revision": 1}
        frappe.flags.isp_work_completion = "outer-server-scope"
        try:
            with patch("kingslink_isp.api.complete_installation", side_effect=frappe.ValidationError("QA completion failure")):
                with self.assertRaises(frappe.ValidationError): ops.update_work_order(**args)
            self.assertEqual(frappe.flags.isp_work_completion, "outer-server-scope")
        finally: frappe.flags.pop("isp_work_completion", None)
        self.assertEqual(frappe.db.get_value("ISP Work Order", result["work_order"], "status"), "In Progress")
        self.assertFalse(frappe.db.exists("ISP Billing Period", {"subscription": result["subscription"]}))
        failed_args = self.args()
        before = self.counts()
        frappe.db.savepoint("qa_onboard_installation")
        with patch("kingslink_isp.operations.create_work_order", side_effect=frappe.ValidationError("QA job insertion fault")):
            with self.assertRaises(frappe.ValidationError): api.onboard(**failed_args)
        frappe.db.rollback(save_point="qa_onboard_installation")
        self.assertEqual(self.counts(), before)
        self.assertTrue(api.onboard(**failed_args)["work_order"])

    def test_unassigned_branch_operator_cannot_onboard_or_create_job(self):
        user = frappe.get_doc({"doctype": "User", "email": "qa-auto-work-" + uuid4().hex[:8] + "@example.com", "first_name": "QA field operator",
                               "send_welcome_email": 0, "roles": [{"role": "ISP Operator"}]}).insert(ignore_permissions=True)
        before = self.counts()
        frappe.set_user(user.name)
        with self.assertRaises(frappe.PermissionError): api.onboard(**self.args())
        self.assertEqual(self.counts(), before)
        frappe.set_user("Administrator")
        frappe.get_doc({"doctype": "ISP Branch Access", "branch": self.branch, "user": user.name}).insert()
        frappe.set_user(user.name)
        self.assertTrue(api.onboard(**self.args())["work_order"])
