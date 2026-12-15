"""Run only on a disposable, explicitly marked ERPNext test site.

bench --site <qa-site> set-config kingslink_isp_test_site 1
bench --site <qa-site> run-tests --app kingslink_isp --module kingslink_isp.tests.test_flow
Native submitted fixture documents roll back under IntegrationTestCase. No bridge HTTP.
"""
import json
import unittest
from contextlib import contextmanager
from unittest.mock import patch
from uuid import uuid4
from datetime import timedelta
import frappe
from frappe.tests import IntegrationTestCase
from frappe.utils import getdate, now_datetime
from frappe.utils.password import decrypt
from kingslink_isp import api, billing, bridge, permissions
from kingslink_isp.models import save_internal


class TestISPFlow(IntegrationTestCase):
    def setUp(self):
        if not frappe.conf.get("kingslink_isp_test_site"):
            self.skipTest("Disposable kingslink_isp_test_site flag required")
        if not frappe.db.exists("Company", "Kingslink"):
            self.skipTest("Bootstrap Kingslink/PHP on disposable site before financial rehearsal")
        frappe.set_user("Administrator")
        self.queue = patch("frappe.enqueue").start()
        self.addCleanup(patch.stopall)
        self.addCleanup(frappe.set_user, "Administrator")
        initial_settings = frappe.get_single("ISP Settings")
        initial_settings.company, initial_settings.enabled = "Kingslink", 0
        initial_settings.save()
        branch = frappe.new_doc("ISP Branch")
        branch.update({"external_key": str(uuid4()), "branch_name": "QA isolated branch", "company": "Kingslink", "enabled": 1})
        self.branch = branch.insert().name
        gateway = frappe.new_doc("ISP Gateway")
        gateway.update({"external_key": str(uuid4()), "gateway_name": "QA simulated gateway", "branch": self.branch, "enabled": 1})
        self.gateway = gateway.insert().name
        item = frappe.new_doc("Item")
        item.update({"item_code": "QA-ISP-" + uuid4().hex[:8], "item_name": "QA monthly connectivity", "item_group": frappe.db.get_value("Item Group", {"is_group": 0}, "name"), "stock_uom": "Nos", "is_stock_item": 0})
        item.insert()
        plan = frappe.new_doc("ISP Plan")
        plan.update({"plan_name": "QA 100", "company": "Kingslink", "item": item.name, "access_kind": "pppoe", "monthly_centavos": 129900, "download_kbps": 100000, "upload_kbps": 20000, "enabled": 1})
        self.plan = plan.insert().name
        settings = frappe.get_single("ISP Settings")
        settings.update({"company": "Kingslink", "enabled": 1, "bridge_branch": self.branch, "bridge_url": "https://127.0.0.1", "bridge_key_id": "qa", "bridge_secret": "q" * 40})
        settings.save()

    def onboard(self, **extra):
        args = {"request_id": str(uuid4()), "branch": self.branch, "plan": self.plan, "gateway": self.gateway,
                "customer_name": "Fictional ISP customer", "billing_mode": "Prepaid", "account_mode": "auto", "create_installation_work": 0, **extra}
        return api.onboard(**args), args

    def install(self, result):
        sub = frappe.get_doc("ISP Subscription", result["subscription"])
        return api.complete_installation(sub.name, str(sub.modified), "QA simulated installation checklist; no physical device operation")

    def receipt(self, invoice, amount):
        from erpnext.accounts.doctype.payment_entry.payment_entry import get_payment_entry
        cash = frappe.db.get_value("Company", "Kingslink", "default_cash_account") or frappe.db.get_value("Account", {"company": "Kingslink", "account_type": "Cash", "is_group": 0}, "name")
        self.assertTrue(cash, "Native fixture company needs a PHP cash account")
        pe = get_payment_entry("Sales Invoice", invoice, party_amount=amount, bank_account=cash)
        pe.reference_no, pe.reference_date = "QA-" + uuid4().hex, getdate(now_datetime())
        pe.insert()
        pe.submit()
        return pe

    def test_onboarding_replay_no_invoice_or_plain_credentials(self):
        result, args = self.onboard(account_mode="manual", username="qa-" + uuid4().hex[:12], password="QA-private-only-2026!")
        self.assertEqual(api.onboard(**args)["subscription"], result["subscription"])
        self.assertTrue(api.onboard(**args)["replayed"])
        with self.assertRaises(frappe.ValidationError): api.onboard(**{**args, "customer_name": "Changed retry"})
        self.assertFalse(frappe.db.exists("ISP Billing Period", {"subscription": result["subscription"]}))
        sub = frappe.get_doc("ISP Subscription", result["subscription"])
        self.assertEqual(sub.installation_status, "Pending")
        self.assertFalse(sub.desired_enabled)
        row = frappe.get_doc("ISP Outbox", {"subscription": sub.name, "operation": "subscriber.upsert"})
        self.assertNotIn(args["password"], row.payload_cipher)
        self.assertEqual(json.loads(decrypt(row.payload_cipher))["service"]["password"], args["password"])
        self.assertNotIn(args["password"], json.dumps(api.dashboard(self.branch), default=str))
        self.assertNotIn("password", api.subscription_status(sub.name))
        self.assertTrue(all(call.kwargs.get("enqueue_after_commit") for call in self.queue.call_args_list))
        sub.account_mode = "auto"
        with self.assertRaises(frappe.ValidationError): sub.save()

    def test_install_invoice_partial_full_receipt_and_cancellation(self):
        result, _ = self.onboard()
        installed = self.install(result)
        invoice = frappe.get_doc("Sales Invoice", installed["invoice"])
        self.assertEqual(invoice.docstatus, 1)
        self.assertEqual(invoice.company, "Kingslink")
        self.assertEqual(invoice.currency, "PHP")
        self.assertFalse(installed["status"]["desired_enabled"])
        self.assertTrue(self.install(result)["replayed"])
        self.assertEqual(frappe.db.count("ISP Billing Period", {"subscription": result["subscription"]}), 1)
        total = float(invoice.grand_total)
        self.receipt(invoice.name, total / 2)
        sub, _ = billing.reconcile(result["subscription"])
        self.assertFalse(sub.desired_enabled)
        final = self.receipt(invoice.name, total / 2)
        sub, _ = billing.reconcile(result["subscription"])
        self.assertTrue(sub.desired_enabled)
        enabled_sequence = sub.desired_sequence
        self.assertFalse(sub.observed_fresh)
        self.assertNotEqual(sub.observed_state, "applied", "Payment is not gateway evidence")
        final.cancel()
        sub, _ = billing.reconcile(sub.name)
        self.assertFalse(sub.desired_enabled)
        self.assertGreater(sub.desired_sequence, enabled_sequence)

    def test_postpaid_window_overdue_and_manual_hold(self):
        result, _ = self.onboard(billing_mode="Postpaid")
        installed = self.install(result)
        self.assertTrue(installed["status"]["desired_enabled"])
        row = frappe.get_doc("ISP Billing Period", {"subscription": result["subscription"]})
        # Isolated reconciliation clock only, never exposed as a user API argument.
        future = getdate(row.due_date) + timedelta(days=1)
        sub, _ = billing.reconcile(result["subscription"], today=future)
        self.assertFalse(sub.desired_enabled, "Overdue earlier period blocks another term")
        sub.manual_hold = 1
        save_internal(sub)
        sub, _ = billing.reconcile(sub.name)
        self.assertFalse(sub.desired_enabled)

    def test_branch_scope_native_lists_and_immutable_ownership(self):
        result, _ = self.onboard()
        email = "qa-" + uuid4().hex[:10] + "@example.com"
        user = frappe.get_doc({"doctype": "User", "email": email, "first_name": "QA", "send_welcome_email": 0, "roles": [{"role": "ISP Viewer"}]}).insert(ignore_permissions=True)
        frappe.set_user(user.name)
        with self.assertRaises(frappe.PermissionError): api.subscription_status(result["subscription"])
        self.assertNotIn(result["subscription"], frappe.get_list("ISP Subscription", pluck="name"))
        self.assertNotIn(result["customer"], frappe.get_list("Customer", pluck="name"))
        frappe.set_user("Administrator")
        frappe.get_doc({"doctype": "ISP Branch Access", "branch": self.branch, "user": user.name}).insert()
        frappe.set_user(user.name)
        self.assertEqual(api.subscription_status(result["subscription"])["name"], result["subscription"])
        with self.assertRaises(frappe.PermissionError): api.onboard(**self.onboard_args())
        frappe.set_user("Administrator")
        customer = frappe.get_doc("Customer", result["customer"])
        customer.custom_isp_branch = ""
        with self.assertRaises(frappe.ValidationError): customer.save()

    def onboard_args(self):
        return {"request_id": str(uuid4()), "branch": self.branch, "plan": self.plan, "gateway": self.gateway, "customer_name": "Denied"}

    def test_bridge_destination_fails_closed(self):
        for value in ("http://172.16.1.1", "https://169.254.169.254", "https://user:pass@127.0.0.1", "https://127.0.0.1/?x=1", "https://127.0.0.1/#x", "https://example.com"):
            with self.assertRaises(bridge.BridgeError): bridge.destination(value)
        self.assertEqual(bridge.destination("http://127.0.0.1:3080"), "http://127.0.0.1:3080/api/erpnext-bridge/v1/request")

    def test_bridge_exact_signature_fresh_nonce_and_private_failure(self):
        from kingslink_isp.logic import signature
        calls = []
        class Response:
            status_code = 200
            def __enter__(self): return self
            def __exit__(self, *args): pass
            def iter_content(self, size):
                yield json.dumps({"ok": True, "request_id": calls[-1]["request_id"], "data": {"state": "pending"}}).encode()
        class Session:
            trust_env = True
            def __enter__(self): return self
            def __exit__(self, *args): pass
            def post(self, url, **kwargs):
                calls.append({**kwargs, "request_id": json.loads(kwargs["data"])["request_id"], "trust_env": self.trust_env})
                return Response()
        request_id, payload = str(uuid4()), {"branch_id": frappe.db.get_value("ISP Branch", self.branch, "external_key")}
        with patch("kingslink_isp.bridge.requests.Session", Session):
            bridge.request(self.branch, "catalog.read", payload, request_id)
            bridge.request(self.branch, "catalog.read", payload, request_id)
        self.assertEqual(calls[0]["data"], calls[1]["data"])
        self.assertNotEqual(calls[0]["headers"]["x-isp-nonce"], calls[1]["headers"]["x-isp-nonce"])
        self.assertFalse(calls[0]["allow_redirects"])
        self.assertFalse(calls[0]["trust_env"])
        headers = calls[0]["headers"]
        self.assertEqual(headers["x-isp-signature"], signature("q" * 40, calls[0]["data"], headers["x-isp-timestamp"], headers["x-isp-nonce"]))
        Response.status_code = 302
        with patch("kingslink_isp.bridge.requests.Session", Session):
            with self.assertRaisesRegex(bridge.BridgeError, "^BRIDGE_HTTP_302$"):
                bridge.request(self.branch, "catalog.read", payload)

    def test_native_documents_cannot_omit_customer_branch_to_bypass_scope(self):
        other = frappe.new_doc("ISP Branch")
        other.update({"external_key": str(uuid4()), "branch_name": "QA foreign branch", "company": "Kingslink", "enabled": 1})
        other.insert()
        customer = frappe.new_doc("Customer")
        customer.flags.isp_internal = True
        customer.update({"customer_name": "QA private foreign customer", "customer_type": "Individual", "custom_isp_branch": other.name, "custom_isp_external_key": str(uuid4())})
        customer.insert(ignore_permissions=True)
        email = "qa-finance-" + uuid4().hex[:8] + "@example.com"
        user = frappe.get_doc({"doctype": "User", "email": email, "first_name": "QA finance", "send_welcome_email": 0, "roles": [{"role": "ISP Finance"}]}).insert(ignore_permissions=True)
        frappe.get_doc({"doctype": "ISP Branch Access", "branch": self.branch, "user": user.name}).insert()
        frappe.set_user(user.name)
        invoice = frappe.new_doc("Sales Invoice")
        invoice.customer, invoice.company = customer.name, "Kingslink"
        with self.assertRaises(frappe.PermissionError): billing.validate_native(invoice)
        receipt = frappe.new_doc("Payment Entry")
        receipt.party_type, receipt.party, receipt.company = "Customer", customer.name, "Kingslink"
        with self.assertRaises(frappe.PermissionError): billing.validate_native(receipt)
        self.assertEqual(invoice.custom_isp_branch, other.name)
        self.assertEqual(receipt.custom_isp_branch, other.name)

    def test_injected_subscription_or_period_key_cannot_bypass_native_scope(self):
        result, _ = self.onboard()
        ordinary = frappe.get_doc({"doctype": "Customer", "customer_name": "QA ordinary customer", "customer_type": "Individual"}).insert()
        invoice = frappe.new_doc("Sales Invoice")
        invoice.customer, invoice.company, invoice.custom_isp_subscription = ordinary.name, "Kingslink", result["subscription"]
        with self.assertRaisesRegex(frappe.ValidationError, "Invoice subscription mismatch"):
            billing.validate_native(invoice)
        invoice.custom_isp_subscription, invoice.custom_isp_branch = None, None
        invoice.custom_isp_period_key = "injected-period-key"
        with self.assertRaises(frappe.ValidationError): billing.validate_native(invoice)
        email = "qa-finance-injection-" + uuid4().hex[:8] + "@example.com"
        user = frappe.get_doc({"doctype": "User", "email": email, "first_name": "QA unrelated finance", "send_welcome_email": 0, "roles": [{"role": "ISP Finance"}]}).insert(ignore_permissions=True)
        frappe.set_user(user.name)  # No access to the subscription's branch.
        invoice = frappe.new_doc("Sales Invoice")
        invoice.customer, invoice.company, invoice.custom_isp_subscription = ordinary.name, "Kingslink", result["subscription"]
        with self.assertRaises(frappe.PermissionError): billing.validate_native(invoice)

    def test_postpaid_catchup_is_bounded_ordered_and_never_hides_debt(self):
        from kingslink_isp.logic import month_date
        result, _ = self.onboard(billing_mode="Postpaid")
        self.install(result)
        sub = frappe.get_doc("ISP Subscription", result["subscription"])
        anchor = month_date(getdate(now_datetime()), -5)
        sub.billing_start, sub.billing_cursor = anchor, anchor
        save_internal(sub)  # Private outage fixture only, not a public backdating API.
        sub, _ = billing.reconcile(sub.name)
        self.assertFalse(sub.desired_enabled)
        self.assertEqual(getdate(sub.billing_cursor), month_date(anchor, 3))
        self.assertLessEqual(frappe.db.count("ISP Billing Period", {"subscription": sub.name}), 4)
        sub, _ = billing.reconcile(sub.name)
        self.assertFalse(sub.desired_enabled, "Earlier unpaid invoices block access after catch-up")
        rows = frappe.get_all("ISP Billing Period", filters={"subscription": sub.name}, pluck="period_start", order_by="period_start")
        self.assertEqual([getdate(value) for value in rows], [month_date(anchor, i) for i in range(6)])

    def test_gateway_hold_or_limited_mode_is_not_full_confirmation(self):
        result, _ = self.onboard()
        sub = frappe.get_doc("ISP Subscription", result["subscription"])
        sub.desired_enabled, sub.desired_sequence = 1, 10
        save_internal(sub)
        value = {"desired": {"sequence": 10, "enabled": False}, "activation": {"state": "applied"},
                 "observed": {"state": "applied", "fresh": True, "mode": "blocked", "observed_at": "2026-12-15T00:00:00Z"}}
        with patch("kingslink_isp.bridge.request", return_value=value): bridge.refresh_status(sub)
        self.assertEqual(sub.observed_state, "blocked")
        value["desired"]["enabled"], value["observed"]["mode"] = True, "payment_only"
        with patch("kingslink_isp.bridge.request", return_value=value): bridge.refresh_status(sub)
        self.assertEqual(sub.observed_state, "limited")
        value["observed"]["mode"] = "full"
        with patch("kingslink_isp.bridge.request", return_value=value): bridge.refresh_status(sub)
        self.assertEqual(sub.observed_state, "applied")

    def test_revoke_requires_current_ack_and_matching_observation(self):
        result, _ = self.onboard()
        sub = frappe.get_doc("ISP Subscription", result["subscription"])
        sub.desired_enabled, sub.desired_sequence = 0, 7
        save_internal(sub)
        value = {"desired": {"sequence": 7, "enabled": False, "mode": "blocked"},
                 "activation": {"state": "pending"}, "observed": {"state": "applied", "fresh": True,
                 "mode": "full", "observed_at": api.iso(now_datetime())}}
        with patch("kingslink_isp.bridge.request", return_value=value): bridge.refresh_status(sub)
        status = api.subscription_status(sub.name)
        self.assertEqual(status["observed_state"], "revoking")
        self.assertFalse(status["observed_fresh"])
        self.assertEqual(status["observed_mode"], "unknown")
        self.assertEqual(status["last_known_observation"]["mode"], "full")
        value["activation"]["state"] = "applied"
        with patch("kingslink_isp.bridge.request", return_value=value): bridge.refresh_status(sub)
        self.assertEqual(sub.observed_state, "revoking", "ACK alone cannot reuse an old full witness for blocked mode")
        self.assertFalse(sub.observed_fresh)
        value["observed"]["mode"] = "blocked"
        with patch("kingslink_isp.bridge.request", return_value=value): bridge.refresh_status(sub)
        self.assertEqual(sub.observed_state, "applied")
        self.assertTrue(sub.observed_fresh)
        self.assertEqual(api.subscription_status(sub.name)["observed_mode"], "blocked")
        sub.desired_enabled, sub.desired_sequence = 1, 8
        save_internal(sub)
        value["desired"] = {"sequence": 8, "enabled": True, "mode": "full"}
        value["activation"]["state"] = "pending"
        with patch("kingslink_isp.bridge.request", return_value=value): bridge.refresh_status(sub)
        self.assertEqual(sub.observed_state, "pending")
        self.assertFalse(sub.observed_fresh)
        value["activation"]["state"], value["observed"]["mode"] = "applied", "full"
        with patch("kingslink_isp.bridge.request", return_value=value): bridge.refresh_status(sub)
        self.assertTrue(api.subscription_status(sub.name)["observed_fresh"])
        sub.observed_at = now_datetime() - timedelta(seconds=21)
        save_internal(sub)
        stale = api.subscription_status(sub.name)
        self.assertFalse(stale["observed_fresh"])
        self.assertEqual(stale["observed_state"], "stale")
        self.assertEqual(stale["observed_mode"], "unknown")
        self.assertEqual(stale["last_known_observation"]["mode"], "full")
        row = next(row for row in api.dashboard(self.branch)["subscriptions"] if row["name"] == sub.name)
        self.assertFalse(row["observed_fresh"], "Dashboard uses the same conservative native witness deadline")
        self.assertEqual(row["observed_mode"], "unknown")

    def test_pppoe_credentials_scoped_operator_only_and_never_in_audit_or_read_models(self):
        result, _ = self.onboard()  # Exercises the generated, otherwise unrevealed secret.
        sub = frappe.get_doc("ISP Subscription", result["subscription"])
        expected = sub.get_password("password")
        value = api.pppoe_credentials(sub.name)
        self.assertEqual(set(value), {"username", "password"})
        self.assertEqual(value["password"], expected)
        self.assertEqual(value["username"], sub.username)
        self.assertIn("no-store", frappe.local.response_headers["Cache-Control"])
        audit = frappe.get_all("Comment", filters={"reference_doctype": "ISP Subscription", "reference_name": sub.name, "comment_type": "Info"}, fields=["content", "owner"])
        self.assertTrue(any("PPPoE credentials viewed" in row.content and "Administrator" in row.content for row in audit))
        self.assertNotIn(expected, json.dumps(audit))
        self.assertNotIn(sub.username, json.dumps(audit))
        self.assertNotIn(expected, json.dumps(api.dashboard(self.branch), default=str))
        self.assertNotIn("password", api.subscription_status(sub.name))
        users = []
        for role in ("ISP Operator", "ISP Finance", "ISP Viewer"):
            user = frappe.get_doc({"doctype": "User", "email": "qa-reveal-" + uuid4().hex[:8] + "@example.com", "first_name": "QA reveal", "send_welcome_email": 0, "roles": [{"role": role}]}).insert(ignore_permissions=True)
            frappe.get_doc({"doctype": "ISP Branch Access", "branch": self.branch, "user": user.name}).insert()
            users.append(user.name)
        frappe.set_user(users[0])
        self.assertEqual(api.pppoe_credentials(sub.name)["password"], expected)
        frappe.set_user("Administrator")
        frappe.db.delete("ISP Branch Access", {"branch": self.branch, "user": users[0]})
        for user in users:
            frappe.set_user(user)
            with self.assertRaises(frappe.PermissionError): api.pppoe_credentials(sub.name)
        frappe.set_user("Guest")
        with self.assertRaises(frappe.PermissionError): api.pppoe_credentials(sub.name)
        frappe.set_user("Administrator")
        sub = frappe.get_doc("ISP Subscription", sub.name)
        sub.closed = 1
        save_internal(sub)
        with self.assertRaises(frappe.ValidationError): api.pppoe_credentials(sub.name)
        sub.closed, sub.username = 0, ""
        save_internal(sub)
        with self.assertRaises(frappe.ValidationError): api.pppoe_credentials(sub.name)
        for doctype in ("ISP Plan", "ISP Branch", "ISP Gateway", "ISP Subscription"):
            self.assertTrue(frappe.get_meta(doctype).get_field("external_key").no_copy)
        original_plan = frappe.get_doc("ISP Plan", self.plan)
        # Frappe copy_doc defaults to ignore_no_copy=True; native duplication
        # explicitly honors metadata rather than carrying immutable ownership.
        plan = frappe.copy_doc(original_plan, ignore_no_copy=False)
        self.assertFalse(plan.external_key)
        plan.access_kind, plan.plan_name = "ipoe", "QA IPoE"
        plan.insert()
        self.assertTrue(plan.external_key)
        self.assertNotEqual(plan.external_key, original_plan.external_key)
        ipoe, _ = self.onboard(plan=plan.name, mac_address="02:11:22:33:44:55")
        with self.assertRaises(frappe.ValidationError): api.pppoe_credentials(ipoe["subscription"])

    def test_configured_company_can_be_renamed_but_not_replaced_with_existing_agreements(self):
        from kingslink_isp.models import company, company_selection
        def setting(doctype, field, *args, **kwargs):
            return "Renamed ISP Company" if doctype == "ISP Settings" else "Asia/Manila"
        with patch("frappe.db.get_single_value", side_effect=setting), patch("frappe.db.get_value", return_value="PHP"):
            company("Renamed ISP Company")
            with self.assertRaises(frappe.ValidationError): company("Other Company")
            with patch("frappe.db.exists", return_value=True):
                with self.assertRaisesRegex(frappe.ValidationError, "reviewed migration"):
                    company_selection("Other Company", "Renamed ISP Company")
        with patch("frappe.db.get_single_value", side_effect=setting), patch("frappe.db.get_value", return_value="USD"):
            with self.assertRaises(frappe.ValidationError): company("Renamed ISP Company")

    def test_native_untagged_records_require_genuine_native_roles(self):
        result, _ = self.onboard()
        installed = self.install(result)
        source_invoice = frappe.get_doc("Sales Invoice", installed["invoice"])
        ordinary = frappe.get_doc({"doctype": "Customer", "customer_name": "QA ordinary ERP " + uuid4().hex[:8],
                                   "customer_type": "Individual"}).insert()
        invoice = frappe.copy_doc(source_invoice, ignore_no_copy=False)
        invoice.docstatus, invoice.customer = 0, ordinary.name
        invoice.custom_isp_branch = invoice.custom_isp_subscription = invoice.custom_isp_period_key = None
        invoice.insert()
        invoice.submit()
        payment = self.receipt(invoice.name, invoice.grand_total)
        docs = (ordinary, invoice, payment)
        for doc in docs: self.assertFalse(doc.get("custom_isp_branch"))
        def user_with(*roles):
            return frappe.get_doc({"doctype": "User", "email": "qa-native-" + uuid4().hex[:8] + "@example.com",
                                   "first_name": "QA native scope", "send_welcome_email": 0,
                                   "roles": [{"role": role} for role in roles]}).insert(ignore_permissions=True).name
        for role in ("ISP Viewer", "ISP Finance", "ISP Operator"):
            frappe.set_user("Administrator")
            user = user_with(role)
            for assigned in (False, True):
                frappe.set_user("Administrator")
                if assigned: frappe.get_doc({"doctype": "ISP Branch Access", "branch": self.branch, "user": user}).insert()
                frappe.set_user(user)
                for doc in docs:
                    self.assertFalse(frappe.has_permission(doc.doctype, "read", doc=doc), (role, assigned, doc.doctype))
                    self.assertEqual(frappe.get_list(doc.doctype, filters={"name": doc.name}, pluck="name"), [])
                    with self.assertRaises(frappe.PermissionError): doc.check_permission("read")
                if role == "ISP Finance":
                    draft = frappe.new_doc("Customer")
                    draft.customer_name, draft.customer_type = "Forbidden ordinary customer", "Individual"
                    self.assertFalse(frappe.has_permission("Customer", "create", doc=draft))
                    with self.assertRaises(frappe.PermissionError): draft.insert()
                    for doctype in ("Sales Invoice", "Payment Entry"):
                        draft = frappe.new_doc(doctype)
                        if doctype == "Sales Invoice": draft.customer = ordinary.name
                        else: draft.party_type, draft.party = "Customer", ordinary.name
                        with self.assertRaises(frappe.PermissionError): billing.validate_native(draft)
        frappe.set_user("Administrator")
        owner = user_with("ISP Owner")
        native = user_with("ISP Viewer", "Sales User", "Accounts User")
        for user in (owner, native):
            frappe.set_user(user)
            for doc in docs:
                self.assertTrue(frappe.has_permission(doc.doctype, "read", doc=doc), (permissions.roles(), doc.doctype, permissions.native_grant(doc.doctype, doc=doc)))
                self.assertEqual(frappe.get_list(doc.doctype, filters={"name": doc.name}, pluck="name"), [doc.name])
            self.assertTrue(permissions.native_grant("Customer", permission_type="create"))
        # Existing native accounting roles do not bypass tagged ISP branch scope.
        self.assertFalse(frappe.has_permission("Sales Invoice", "read", doc=source_invoice))

    def test_plan_php_price_exact_edit_snapshot_and_legacy_backfill(self):
        from decimal import Decimal
        from kingslink_isp.install import backfill_plan_prices
        source = frappe.get_doc("ISP Plan", self.plan)
        self.assertEqual(Decimal(str(source.monthly_price)), Decimal("1299"))
        self.assertEqual(source.currency, "PHP")
        plan = frappe.copy_doc(source, ignore_no_copy=False)
        plan.monthly_centavos, plan.monthly_price = None, "1299.01"
        plan.insert()
        self.assertEqual(plan.monthly_centavos, 129901)
        result, _ = self.onboard(plan=plan.name)
        installed = self.install(result)
        invoice = frappe.get_doc("Sales Invoice", installed["invoice"])
        snapshot = frappe.db.get_value("ISP Subscription", result["subscription"], "plan_snapshot")
        self.assertEqual(json.loads(snapshot)["monthly_centavos"], 129901)
        original_total = invoice.grand_total
        plan.monthly_price = "1399.02"
        plan.save()
        self.assertEqual(plan.monthly_centavos, 139902)
        self.assertEqual(frappe.db.get_value("ISP Subscription", result["subscription"], "plan_snapshot"), snapshot)
        self.assertEqual(frappe.db.get_value("Sales Invoice", invoice.name, "grand_total"), original_total)
        for invalid in ("0", "-1", "1299.001"):
            draft = frappe.copy_doc(source, ignore_no_copy=False)
            draft.monthly_price, draft.monthly_centavos = invalid, None
            with self.assertRaises(frappe.ValidationError): draft.insert()
        draft = frappe.copy_doc(source, ignore_no_copy=False)
        draft.monthly_price, draft.monthly_centavos = "1299.01", 129900
        with self.assertRaises(frappe.ValidationError): draft.insert()
        plan.reload()
        plan.monthly_centavos += 1
        with self.assertRaises(frappe.ValidationError): plan.save()
        # Rehearse an existing row before the display field migration.
        frappe.db.set_value("ISP Plan", source.name, {"monthly_price": 0, "currency": ""}, update_modified=False)
        backfill_plan_prices()
        backfill_plan_prices()
        source.reload()
        self.assertEqual(Decimal(str(source.monthly_price)), Decimal("1299"))
        self.assertEqual(source.monthly_centavos, 129900)
        self.assertEqual(source.currency, "PHP")
        self.assertEqual(frappe.db.get_value("ISP Subscription", result["subscription"], "plan_snapshot"), snapshot)

    def test_configuration_revision_survives_telemetry_but_fences_stale_actions(self):
        result, _ = self.onboard()
        sub = frappe.get_doc("ISP Subscription", result["subscription"])
        self.assertEqual(sub.configuration_revision, 1)
        original_modified = str(sub.modified)
        value = {"desired": {"sequence": sub.desired_sequence, "enabled": False, "mode": "blocked"},
                 "activation": {"state": "pending"}, "observed": {"state": "unknown", "fresh": False}}
        with patch("kingslink_isp.bridge.request", return_value=value): bridge.refresh_status(sub)
        self.assertNotEqual(str(sub.modified), original_modified)
        self.assertEqual(sub.configuration_revision, 1)
        installed = api.complete_installation(sub.name, expected_modified=original_modified,
                         evidence="QA installation with a newer telemetry sample", expected_configuration_revision=1)
        self.assertEqual(installed["status"]["configuration_revision"], 2)
        sub.reload()
        billing.reconcile(sub.name)
        sub.reload()
        self.assertEqual(sub.configuration_revision, 2)
        prior_modified = str(sub.modified)
        with patch("kingslink_isp.bridge.request", return_value=value): bridge.refresh_status(sub)
        held = api.set_hold(sub.name, expected_modified=prior_modified, held=1,
                            reason="QA hold after observation", expected_configuration_revision=2)
        self.assertEqual(held["configuration_revision"], 3)
        with self.assertRaises(frappe.TimestampMismatchError):
            api.set_hold(sub.name, held=0, reason="QA stale release", expected_configuration_revision=2)
        released = api.set_hold(sub.name, held=0, reason="QA valid release", expected_configuration_revision=3)
        self.assertEqual(released["configuration_revision"], 4)
        held = api.set_hold(sub.name, held=1, reason="QA hold again ABA", expected_configuration_revision=4)
        self.assertEqual(held["configuration_revision"], 5)
        with self.assertRaises(frappe.TimestampMismatchError):
            api.set_hold(sub.name, held=0, reason="QA old release ABA", expected_configuration_revision=3)
        sub.reload()
        sub.phone = "QA contact update"
        sub.save()
        self.assertEqual(sub.configuration_revision, 6)
        sub.configuration_revision = 100
        with self.assertRaises(frappe.ValidationError): sub.save()
        sub.reload()
        with self.assertRaises(frappe.TimestampMismatchError):
            api.set_hold(sub.name, expected_modified=original_modified, held=0, reason="QA legacy stale timestamp")
        api.set_hold(sub.name, expected_modified=str(sub.modified), held=0, reason="QA legacy current timestamp")
        self.assertEqual(api.subscription_status(sub.name)["configuration_revision"], 7)

    def test_multiline_postal_address_preserved_but_bridge_projected_safely(self):
        address = "Line 1\r\nBarangay\tSample\nMunicipality"
        result, _ = self.onboard(address=address)
        self.assertEqual(frappe.db.get_value("ISP Subscription", result["subscription"], "address"), address)
        row = frappe.get_doc("ISP Outbox", {"subscription": result["subscription"], "operation": "subscriber.upsert"})
        payload = json.loads(decrypt(row.payload_cipher))
        self.assertEqual(payload["customer"]["address"], "Line 1 Barangay Sample Municipality")
        before = tuple(frappe.db.count(doctype) for doctype in ("Customer", "ISP Subscription", "ISP Outbox"))
        for invalid in ({"customer_name": "Invalid\x00name"}, {"phone": "Invalid\x00phone"}, {"address": "Invalid\x0baddress"}):
            with self.assertRaises(frappe.ValidationError): self.onboard(**invalid)
            self.assertEqual(tuple(frappe.db.count(doctype) for doctype in ("Customer", "ISP Subscription", "ISP Outbox")), before)

    def test_installation_request_replays_original_result_without_side_effects(self):
        result, _ = self.onboard()
        sub = frappe.get_doc("ISP Subscription", result["subscription"])
        args = {"subscription": sub.name, "request_id": str(uuid4()), "expected_modified": str(sub.modified),
                "expected_configuration_revision": sub.configuration_revision,
                "evidence": "QA immutable installation request evidence"}
        before = tuple(frappe.db.count(d) for d in ("Customer", "ISP Subscription", "ISP Billing Period", "Sales Invoice", "ISP Outbox"))
        with self.assertRaises(frappe.ValidationError): api.complete_installation(**{**args, "request_id": "not-a-uuid"})
        self.assertEqual(tuple(frappe.db.count(d) for d in ("Customer", "ISP Subscription", "ISP Billing Period", "Sales Invoice", "ISP Outbox")), before)
        completed = api.complete_installation(**args)
        self.assertFalse(completed["replayed"])
        self.assertTrue(completed["invoice"])
        def assert_exact_replay():
            before = tuple(frappe.db.count(d) for d in ("ISP Billing Period", "Sales Invoice", "ISP Outbox"))
            record = frappe.get_doc("ISP Subscription", sub.name)
            version, modified = record.configuration_revision, record.modified
            with patch("kingslink_isp.billing.reconcile", side_effect=AssertionError("Replay must not reconcile")):
                replay = api.complete_installation(**args)
            self.assertTrue(replay["replayed"])
            self.assertEqual(replay["invoice"], completed["invoice"])
            self.assertEqual(replay["status"]["configuration_revision"], version)
            self.assertEqual(frappe.db.get_value("ISP Subscription", sub.name, "modified"), modified)
            self.assertEqual(tuple(frappe.db.count(d) for d in ("ISP Billing Period", "Sales Invoice", "ISP Outbox")), before)
        assert_exact_replay()  # Frozen original token predates its own successful config bump.
        sub.reload()
        sub.observed_state = "pending"
        self.assertFalse(sub.flags.get("isp_internal"))
        save_internal(sub)
        self.assertFalse(sub.flags.get("isp_internal"), "Internal privilege must not escape the helper")
        sub.phone = "QA later contact edit"
        sub.save()
        api.set_hold(sub.name, held=1, reason="QA later hold", expected_configuration_revision=sub.configuration_revision)
        assert_exact_replay()  # A replay is a read of its result, never an unhold/reinstall.
        self.assertTrue(api.subscription_status(sub.name)["manual_hold"])
        with self.assertRaises(frappe.ValidationError): api.complete_installation(**{**args, "evidence": "QA altered installation evidence"})
        with self.assertRaises(frappe.TimestampMismatchError):
            api.set_hold(sub.name, held=0, reason="QA genuinely stale new action", expected_configuration_revision=args["expected_configuration_revision"])
        with self.assertRaises(frappe.ValidationError): api.complete_installation(**{**args, "request_id": str(uuid4())})
        sub.reload()
        sub.installation_request_fingerprint = "forged"
        with self.assertRaises(frappe.ValidationError): sub.save()

    def test_save_internal_restores_scope_even_when_save_raises(self):
        result, _ = self.onboard()
        sub = frappe.get_doc("ISP Subscription", result["subscription"])
        with patch.object(sub, "save", side_effect=frappe.ValidationError("QA scoped failure")):
            with self.assertRaises(frappe.ValidationError): save_internal(sub)
        self.assertNotIn("isp_internal", sub.flags)
        self.assertFalse(sub.flags.get("ignore_permissions"))
        sub.flags.isp_internal = "outer-scope"
        with patch.object(sub, "save", side_effect=frappe.ValidationError("QA nested scoped failure")):
            with self.assertRaises(frappe.ValidationError): save_internal(sub)
        self.assertEqual(sub.flags.isp_internal, "outer-scope")
        sub.flags.pop("isp_internal")
